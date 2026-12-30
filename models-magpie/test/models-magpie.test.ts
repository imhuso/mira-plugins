import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import { STATUS_CONTRIBUTION_POINT, type StatusItem, type StatusItemContributor } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  createModelsMagpiePlugin,
  DEFAULT_MAGPIE_PROBE_PORTS,
  discoverLocalMagpie,
  extractRouteAlerts,
  extractServedModelFromRoute,
  formatServedModelShort,
  MAGPIE_YIELDED_MESSAGE,
  MIRA_MAGPIE_DEV_USER_AGENT,
  MIRA_MAGPIE_USER_AGENT,
  parseMagpieGatewayAddr,
  parseMagpieQuotaCliOutput,
  probeLocalMagpie,
  quotaKeyFromModel,
  readLastMagpieRoute,
  readMagpieGatewayBaseUrl,
  resolveMagpieGroupCandidatesFromConfig,
  resolveMagpieGroupTargetFromConfig,
  resolveMiraMagpieUserAgent,
  resolveMiraMagpieVersion,
  routeModelMatches,
  sanitizeMagpieMaxOutputTokens,
  selectMagpieProtocol,
  selectProtocolFromNativeEndpoints,
  type MagpiePluginStatus,
} from "../src/index.ts";

/** Magpie names daily routing logs by local calendar date, matching readLastMagpieRoute. */
function localDayString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function startMockMagpieServer(): Promise<{
  port: number;
  baseUrl: string;
  seenUserAgents: string[];
  close: () => Promise<void>;
}> {
  const seenUserAgents: string[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (typeof req.headers["user-agent"] === "string") {
        seenUserAgents.push(req.headers["user-agent"]);
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "auto/claude-opus-5.5", name: "Auto Claude Opus 5.5", context_window: 200000 },
              { id: "gpt-5.2", name: "GPT-5.2", context_window: 128000 },
              { id: "deepseek-r1", name: "DeepSeek R1", context_window: 64000 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        seenUserAgents,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

describe("@mira/plugin-models-magpie", () => {
  it("selects protocol per model family (including group/ and channel prefixes) and supports uniform apiOverride", () => {
    expect(selectMagpieProtocol("claude-sonnet-4")).toBe("anthropic-messages");
    expect(selectMagpieProtocol("auto/claude-opus-5.5")).toBe("anthropic-messages");
    expect(selectMagpieProtocol("group/claude-opus-5-5")).toBe("anthropic-messages");
    expect(selectMagpieProtocol("sub2api/claude-sonnet-5-5")).toBe("anthropic-messages");
    expect(selectMagpieProtocol("gpt-5")).toBe("openai-responses");
    expect(selectMagpieProtocol("auto/o3-mini")).toBe("openai-responses");
    expect(selectMagpieProtocol("group/gpt-5.4")).toBe("openai-responses");
    expect(selectMagpieProtocol("group/auto-gpt-5.4")).toBe("openai-responses");
    expect(selectMagpieProtocol("codex/gpt-5.4")).toBe("openai-responses");
    expect(selectMagpieProtocol("openai/gpt-4.1")).toBe("openai-responses");
    expect(selectMagpieProtocol("devin/swe-2-1")).toBe("openai-completions");
    expect(selectMagpieProtocol("deepseek-r1")).toBe("openai-completions");
    expect(selectMagpieProtocol("qwen-3-coder")).toBe("openai-completions");

    // Uniform override takes precedence over per-model detection.
    expect(selectMagpieProtocol("claude-sonnet-4", "openai-completions")).toBe(
      "openai-completions",
    );
    expect(selectMagpieProtocol("gpt-5", "anthropic-messages")).toBe(
      "anthropic-messages",
    );

    expect(resolveMiraMagpieVersion({ MIRA_CORE_VERSION: "9.8.7" })).toBe(
      "9.8.7",
    );
    expect(MIRA_MAGPIE_USER_AGENT).toMatch(
      /^Mira\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    );
    expect(MIRA_MAGPIE_DEV_USER_AGENT).toMatch(
      /^Mira-Dev\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    );

    // User-Agent isolates dev/smoke MIRA_HOME from production ~/.mira
    expect(resolveMiraMagpieUserAgent({}, "/Users/alice")).toBe(
      MIRA_MAGPIE_USER_AGENT,
    );
    expect(
      resolveMiraMagpieUserAgent({ MIRA_HOME: "/Users/alice/.mira" }, "/Users/alice"),
    ).toBe(MIRA_MAGPIE_USER_AGENT);
    expect(
      resolveMiraMagpieUserAgent(
        { MIRA_HOME: "/Users/alice/.mira-dev" },
        "/Users/alice",
      ),
    ).toBe(MIRA_MAGPIE_DEV_USER_AGENT);
    expect(
      resolveMiraMagpieUserAgent(
        { MIRA_HOME: "/tmp/mira-smoke-xyz" },
        "/Users/alice",
      ),
    ).toBe(MIRA_MAGPIE_DEV_USER_AGENT);
  });

  it("auto-probes local 127.0.0.1 magpie gateway, lists routing groups, and assigns per-model protocols", async () => {
    const mock = await startMockMagpieServer();
    const emptyConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-no-gw-"));
    try {
      const kernel = createKernel();
      kernel.services.register("secrets", {
        get: async (ref: string) =>
          ref === "secret://magpie" ? "mg-key-mira" : undefined,
      });

      const plugin = createModelsMagpiePlugin({
        probePorts: [mock.port],
        configDir: emptyConfigDir,
      });
      kernel.register(plugin);
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();

      expect(kernel.getState("models-magpie")).toBe("active");
      const status = kernel.services.get<MagpiePluginStatus>("models.magpie.status");
      expect(status.yieldedToPi).toBe(false);
      expect(status.detectedBaseUrl).toBe(mock.baseUrl);

      const providers = kernel.contributions.getAll<ModelProvider>("model.provider");
      expect(providers).toHaveLength(1);
      const magpie = providers[0]!;
      expect(magpie.id).toBe("magpie");
      expect(magpie.sessionAffinity).toBe(true);
      expect(await magpie.apiKey()).toBe("mg-key-mira");
      const expectedUa = resolveMiraMagpieUserAgent();
      expect(await magpie.headers?.()).toEqual({
        "User-Agent": expectedUa,
      });

      const models = await magpie.listModels!();
      expect(mock.seenUserAgents.length).toBeGreaterThan(0);
      expect(mock.seenUserAgents.every((ua) => ua === expectedUa)).toBe(true);
      expect(models.map((m) => [m.id, m.api])).toEqual([
        ["auto/claude-opus-5.5", "anthropic-messages"],
        ["gpt-5.2", "openai-responses"],
        ["deepseek-r1", "openai-completions"],
      ]);

      const testRes = await magpie.test!();
      expect(testRes.ok).toBe(true);

      await kernel.dispose();
    } finally {
      await mock.close();
      fs.rmSync(emptyConfigDir, { recursive: true, force: true });
    }
  });

  it("yields without duplicate registration when models-pi already imported a magpie provider", async () => {
    const kernel = createKernel();
    kernel.services.register("secrets", {
      get: async () => undefined,
    });
    kernel.services.register("models", {
      hasRuntimeProvider: (id: string) => id === "magpie",
    });

    const plugin = createModelsMagpiePlugin({ probePorts: [] });
    kernel.register(plugin);
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    expect(kernel.getState("models-magpie")).toBe("active");
    expect(kernel.contributions.getAll("model.provider")).toHaveLength(0);

    const status = kernel.services.get<MagpiePluginStatus>("models.magpie.status");
    expect(status.yieldedToPi).toBe(true);
    expect(status.statusCode).toBe("yielded_to_runtime");
    expect(status.message).toBe(MAGPIE_YIELDED_MESSAGE);

    await kernel.dispose();
  });

  it("includes 3425 as the first default probe port", () => {
    expect(DEFAULT_MAGPIE_PROBE_PORTS[0]).toBe(3425);
  });

  it("localizes manifest and runtime messages via locales and ctx.t", async () => {
    let language = "en";
    const kernel = createKernel({
      language: () => language,
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "models-magpie", enabled: true, config: {} }],
      },
    });
    kernel.services.register("secrets", { get: async () => undefined });
    kernel.services.register("models", {
      hasRuntimeProvider: (id: string) => id === "magpie",
    });

    const plugin = createModelsMagpiePlugin({ probePorts: [] });
    expect(plugin.name).toBe("Magpie Model Gateway");
    expect(plugin.locales?.["zh-CN"]?.name).toBe("Magpie 模型网关");

    kernel.register(plugin);
    await kernel.reconcile();
    expect(kernel.services.get<MagpiePluginStatus>("models.magpie.status").message).toBe(
      plugin.locales?.en?.messages?.["status.yieldedToRuntime"],
    );
    await kernel.dispose();

    language = "zh-CN";
    const zhKernel = createKernel({
      language: () => language,
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "models-magpie", enabled: true, config: {} }],
      },
    });
    zhKernel.services.register("secrets", { get: async () => undefined });
    zhKernel.services.register("models", {
      hasRuntimeProvider: (id: string) => id === "magpie",
    });
    zhKernel.register(createModelsMagpiePlugin({ probePorts: [] }));
    await zhKernel.reconcile();
    expect(zhKernel.services.get<MagpiePluginStatus>("models.magpie.status").message).toBe(
      "已经通过内置运行时配置接入",
    );
    await zhKernel.dispose();
  });

  it("skips ports returning HTML or 3xx redirects and matches port returning JSON with data array", async () => {
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // Verify manual redirect handling is requested
      expect(init?.redirect).toBe("manual");
      if (url === "http://127.0.0.1:3000/v1/models") {
        return new Response("<html><body>Login</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (url === "http://127.0.0.1:8080/v1/models") {
        return new Response("", {
          status: 302,
          headers: { Location: "/login", "Content-Type": "text/html" },
        });
      }
      if (url === "http://127.0.0.1:3425/v1/models") {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "claude-sonnet-4" }] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const detected = await probeLocalMagpie([3000, 8080, 3425], fakeFetch);
    expect(detected).toBe("http://127.0.0.1:3425/v1");
  });

  it("throws a clear error message when endpoint returns non-JSON instead of raw JSON.parse error", async () => {
    const fakeFetch: typeof fetch = (async () =>
      new Response("<!DOCTYPE html><html>Login</html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "models-magpie",
            config: { baseUrl: "http://127.0.0.1:3000/v1" },
          },
        ],
      },
    });
    kernel.services.register("secrets", {
      get: async () => undefined,
    });

    const plugin = createModelsMagpiePlugin({ fetchImpl: fakeFetch, probePorts: [] });
    kernel.register(plugin);
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    const [magpie] = kernel.contributions.getAll<ModelProvider>("model.provider");
    expect(magpie).toBeDefined();

    await expect(magpie!.listModels!()).rejects.toThrow(
      "http://127.0.0.1:3000/v1/models did not return JSON (content-type: text/html; charset=utf-8); this address is not a Magpie gateway",
    );

    const testRes = await magpie!.test!();
    expect(testRes.ok).toBe(false);
    expect(testRes.error).toContain("did not return JSON");
    expect(testRes.error).toContain("not a Magpie gateway");
    expect(testRes.error).not.toContain("JSON Parse error");

    await kernel.dispose();
  });

  it("maps full magpie gateway metadata (display_name, magpie_label, group, owner, context, modalities, reasoning_levels, tool_call, pricing)", async () => {
    const fakeFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "anthropic/claude-sonnet-4-5",
              object: "model",
              owned_by: "anthropic",
              display_name: "Claude Sonnet 4.5",
              magpie_label: "Claude Sonnet 4.5 · Anthropic",
              context_length: 200000,
              max_output_tokens: 16384,
              modalities: { input: ["text", "image"], output: ["text"] },
              reasoning_levels: ["low", "medium", "high"],
              tool_call: true,
              pricing: {
                prompt: "0.000003",
                completion: "0.000015",
                input_cache_read: "0.0000003",
                input_cache_write: "0.00000375",
              },
            },
            {
              id: "group/team-coder-low",
              object: "model",
              owned_by: "routing",
              display_name: "Team Coder (Low)",
              magpie_label: "Team Coder (Low) · routing",
              context_length: 1000000,
              max_output_tokens: 65536,
              modalities: { input: ["text", "image"] },
              reasoning_levels: ["low"],
              tool_call: false,
              pricing: {
                prompt: 0,
                completion: 0,
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      )) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "models-magpie",
            config: { baseUrl: "http://127.0.0.1:3425/v1" },
          },
        ],
      },
    });
    kernel.services.register("secrets", {
      get: async () => undefined,
    });

    const plugin = createModelsMagpiePlugin({ fetchImpl: fakeFetch, probePorts: [] });
    kernel.register(plugin);
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    const [magpie] = kernel.contributions.getAll<ModelProvider>("model.provider");
    expect(magpie).toBeDefined();

    const models = await magpie!.listModels!();
    expect(models).toHaveLength(2);

    // Routing groups are ordered first inside models-magpie itself so generic pickers need zero special sorting.
    // Composite `magpie_label` ("display name · upstream") drives `group` extraction without duplicating into `description`.
    expect(models[0]).toEqual({
      id: "group/team-coder-low",
      name: "Team Coder (Low)",
      displayName: "Team Coder (Low)",
      owner: "routing",
      group: "Routing group",
      provider: "magpie",
      api: "openai-completions",
      contextWindow: 1000000,
      maxOutputTokens: 65536,
      supportsThinking: true,
      supportsTools: false,
      inputModalities: ["text", "image"],
      reasoningLevels: ["low"],
      pricing: { inputPerMTok: 0, outputPerMTok: 0 },
      cost: { input: 0, output: 0 },
    });

    expect(models[1]).toEqual({
      id: "anthropic/claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      displayName: "Claude Sonnet 4.5",
      owner: "anthropic",
      group: "Anthropic",
      provider: "magpie",
      api: "anthropic-messages",
      contextWindow: 200000,
      maxOutputTokens: 16384,
      supportsThinking: true,
      supportsTools: true,
      inputModalities: ["text", "image"],
      reasoningLevels: ["low", "medium", "high"],
      pricing: { inputPerMTok: 3, outputPerMTok: 15 },
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });

    await kernel.dispose();
  });

  it("prefers /v1/models native_endpoints over ID heuristics, with apiOverride winning and null falling back to heuristics", async () => {
    // Direct helper checks
    expect(
      selectProtocolFromNativeEndpoints("native-agy/gemini-4-neon", ["/v1/messages"]),
    ).toBe("anthropic-messages");
    expect(
      selectProtocolFromNativeEndpoints("opencode-zen-free/subq-savant-1.4-free", [
        "/v1/responses",
      ]),
    ).toBe("openai-responses");
    expect(
      selectProtocolFromNativeEndpoints("devin/claude-opus-5-5", [
        "/v1/chat/completions",
      ]),
    ).toBe("openai-completions");
    // Multi-endpoint upstream: picks ID heuristic when available in the advertised set
    expect(
      selectProtocolFromNativeEndpoints("opendesign/claude-sonnet-5", [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
      ]),
    ).toBe("anthropic-messages");
    expect(
      selectProtocolFromNativeEndpoints("opendesign/gpt-5", [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
      ]),
    ).toBe("openai-responses");
    expect(
      selectProtocolFromNativeEndpoints("opendesign/deepseek-v4", [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
      ]),
    ).toBe("openai-completions");
    // Multi-endpoint when heuristic is not in set: messages > responses > completions
    expect(
      selectProtocolFromNativeEndpoints("custom/model-x", [
        "/v1/responses",
        "/v1/messages",
      ]),
    ).toBe("anthropic-messages");
    // Null / empty / unrecognized endpoints return undefined -> ID heuristic fallback
    expect(selectProtocolFromNativeEndpoints("group/claude-opus-5-5", null)).toBeUndefined();
    expect(selectProtocolFromNativeEndpoints("group/gpt-5", [])).toBeUndefined();
    expect(
      selectProtocolFromNativeEndpoints("group/team-coder-high", ["/v1/systemone"]),
    ).toBeUndefined();
    expect(
      selectMagpieProtocol("native-agy/gemini-4-neon", undefined, ["/v1/messages"]),
    ).toBe("anthropic-messages");
    expect(
      selectMagpieProtocol(
        "native-agy/gemini-4-neon",
        "openai-completions",
        ["/v1/messages"],
      ),
    ).toBe("openai-completions");

    const fakeFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "native-agy/gemini-4-neon",
              display_name: "Gemini 4 Neon",
              magpie_label: "Gemini 4 Neon · Antigravity（官方 CLI）",
              owned_by: "native-agy",
              native_endpoints: ["/v1/messages"],
            },
            {
              id: "opencode-zen-free/subq-savant-1.4-free",
              display_name: "Subq Savant 1.4 Free",
              magpie_label: "Subq Savant 1.4 Free · OpenCode Zen Free",
              native_endpoints: ["/v1/responses"],
            },
            {
              id: "devin/claude-opus-5-5",
              display_name: "Claude Opus 5.5",
              magpie_label: "Claude Opus 5.5 · Devin",
              native_endpoints: ["/v1/chat/completions"],
            },
            {
              id: "opendesign/claude-sonnet-5",
              display_name: "Claude Sonnet 5",
              native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
            },
            {
              id: "group/claude-opus-5-5",
              display_name: "Claude Opus 5.5",
              magpie_label: "Claude Opus 5.5 · routing group",
              native_endpoints: null,
            },
            {
              id: "group/team-coder-high",
              display_name: "编码·复杂",
              magpie_label: "编码·复杂 · routing group",
              native_endpoints: null,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "models-magpie",
            config: { baseUrl: "http://127.0.0.1:3425/v1" },
          },
        ],
      },
    });
    kernel.services.register("secrets", { get: async () => undefined });
    kernel.register(createModelsMagpiePlugin({ fetchImpl: fakeFetch, probePorts: [] }));
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    try {
      const [magpie] = kernel.contributions.getAll<ModelProvider>("model.provider");
      const models = await magpie!.listModels!();
      const apiById = new Map(models.map((m) => [m.id, m.api]));
      expect(apiById.get("native-agy/gemini-4-neon")).toBe("anthropic-messages");
      expect(apiById.get("opencode-zen-free/subq-savant-1.4-free")).toBe("openai-responses");
      expect(apiById.get("devin/claude-opus-5-5")).toBe("openai-completions");
      expect(apiById.get("opendesign/claude-sonnet-5")).toBe("anthropic-messages");
      expect(apiById.get("group/claude-opus-5-5")).toBe("anthropic-messages");
      expect(apiById.get("group/team-coder-high")).toBe("openai-completions");
      expect(models.filter((m) => m.cliBridge).map((m) => m.id)).toEqual([
        "native-agy/gemini-4-neon",
      ]);
      // None of the models should copy magpie_label into description
      for (const m of models) {
        expect(m.description).toBeUndefined();
      }
    } finally {
      await kernel.dispose();
    }

    // apiOverride takes highest precedence over native_endpoints
    const overrideKernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "models-magpie",
            config: {
              baseUrl: "http://127.0.0.1:3425/v1",
              apiOverride: "openai-completions",
            },
          },
        ],
      },
    });
    overrideKernel.services.register("secrets", { get: async () => undefined });
    overrideKernel.register(
      createModelsMagpiePlugin({ fetchImpl: fakeFetch, probePorts: [] }),
    );
    overrideKernel.setPluginEnabled("models-magpie", true);
    await overrideKernel.reconcile();
    try {
      const [magpie] = overrideKernel.contributions.getAll<ModelProvider>("model.provider");
      const models = await magpie!.listModels!();
      expect(models.every((m) => m.api === "openai-completions")).toBe(true);
    } finally {
      await overrideKernel.dispose();
    }
  });

  it("discovers local gateway from gateway.json first and falls back to port probing when missing or unreachable", async () => {
    expect(parseMagpieGatewayAddr("127.0.0.1:4567")).toBe("http://127.0.0.1:4567/v1");
    expect(parseMagpieGatewayAddr("0.0.0.0:4567")).toBe("http://127.0.0.1:4567/v1");
    expect(parseMagpieGatewayAddr(":4567")).toBe("http://127.0.0.1:4567/v1");
    expect(parseMagpieGatewayAddr("http://127.0.0.1:4567")).toBe("http://127.0.0.1:4567/v1");
    expect(parseMagpieGatewayAddr("http://0.0.0.0:4567/v1")).toBe("http://127.0.0.1:4567/v1");
    expect(parseMagpieGatewayAddr("")).toBeUndefined();
    expect(parseMagpieGatewayAddr("not-a-host")).toBeUndefined();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-gw-"));
    try {
      // 1. Valid gateway.json + reachable -> returns gateway.json address without probing fallback ports
      fs.writeFileSync(
        path.join(tmpDir, "gateway.json"),
        JSON.stringify({ addr: "127.0.0.1:4567", pid: 1234, version: "0.1.6430" }),
      );
      expect(readMagpieGatewayBaseUrl(tmpDir)).toBe("http://127.0.0.1:4567/v1");

      const probedUrls: string[] = [];
      const reachableGatewayFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        probedUrls.push(url);
        if (url === "http://127.0.0.1:4567/v1/models") {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("should not probe fallback port");
      }) as typeof fetch;

      const discovered = await discoverLocalMagpie(
        tmpDir,
        [3425, 8317],
        reachableGatewayFetch,
      );
      expect(discovered).toBe("http://127.0.0.1:4567/v1");
      expect(probedUrls).toEqual(["http://127.0.0.1:4567/v1/models"]);

      // 2. Unreachable gateway.json -> falls back to port probing
      const fallbackUrls: string[] = [];
      const fallbackFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        fallbackUrls.push(url);
        if (url === "http://127.0.0.1:8317/v1/models") {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("ECONNREFUSED");
      }) as typeof fetch;

      const fellBack = await discoverLocalMagpie(tmpDir, [3425, 8317], fallbackFetch);
      expect(fellBack).toBe("http://127.0.0.1:8317/v1");
      expect(fallbackUrls[0]).toBe("http://127.0.0.1:4567/v1/models");
      expect(fallbackUrls).toContain("http://127.0.0.1:8317/v1/models");

      // 3. Malformed gateway.json -> falls back cleanly to port probing
      fs.writeFileSync(path.join(tmpDir, "gateway.json"), "{ invalid json");
      expect(readMagpieGatewayBaseUrl(tmpDir)).toBeUndefined();
      const afterInvalid = await discoverLocalMagpie(tmpDir, [8317], fallbackFetch);
      expect(afterInvalid).toBe("http://127.0.0.1:8317/v1");

      // 4. Plugin apply() wires gateway.json discovery automatically when baseUrl is unset
      fs.writeFileSync(
        path.join(tmpDir, "gateway.json"),
        JSON.stringify({ addr: "127.0.0.1:4567" }),
      );
      const kernel = createKernel();
      kernel.services.register("secrets", { get: async () => undefined });
      kernel.register(
        createModelsMagpiePlugin({
          configDir: tmpDir,
          probePorts: [3425],
          fetchImpl: reachableGatewayFetch,
        }),
      );
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();
      try {
        const status = kernel.services.get<MagpiePluginStatus>("models.magpie.status");
        expect(status.detectedBaseUrl).toBe("http://127.0.0.1:4567/v1");
        const [magpie] = kernel.contributions.getAll<ModelProvider>("model.provider");
        expect(magpie?.baseUrl).toBe("http://127.0.0.1:4567/v1");
      } finally {
        await kernel.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts served models and alerts from magpie routing logs", () => {
    expect(quotaKeyFromModel("cursor/composer-2.5")).toBe("cursor");
    expect(quotaKeyFromModel("group/team-coder-medium")).toBeUndefined();
    expect(quotaKeyFromModel("auto/claude-opus-5.5")).toBeUndefined();
    expect(quotaKeyFromModel("magpie/cursor/composer-2.5")).toBeUndefined();

    expect(routeModelMatches("group/auto-claude-opus-5.5", "auto/claude-opus-5.5")).toBe(true);
    expect(routeModelMatches("group/team-scout", "group/team-scout")).toBe(true);
    expect(routeModelMatches("group/team-scout", "group/team-coder-low")).toBe(false);

    expect(
      extractServedModelFromRoute({
        provider: "cursor",
        served: "composer-2.5",
      }),
    ).toBe("cursor/composer-2.5");

    expect(
      extractRouteAlerts({
        status: 200,
        affinity: { kept: false },
        tries: [
          { id: "devin", status: 429 },
          { id: "cursor", status: 200, served: "composer-2.5" },
        ],
      }),
    ).toEqual([
      { key: "fail:devin 429", text: "Failover: devin 429 → cursor" },
      { key: "cache", text: "Switched upstream account; prompt cache invalidated for this turn" },
    ]);

    expect(extractRouteAlerts({ status: 499, tries: [{ id: "cursor", status: 499 }] })).toEqual([]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-tel-"));
    try {
      const now = new Date(2026, 11, 5, 12, 0, 0);
      const routingDir = path.join(tmpDir, "routing");
      fs.mkdirSync(routingDir, { recursive: true });
      fs.writeFileSync(
        path.join(routingDir, `${localDayString(now)}.jsonl`),
        `${JSON.stringify({
          time: new Date(now.getTime() - 5_000).toISOString(),
          session: "sess-1",
          responseId: "resp-123",
          model: "group/team-scout",
          provider: "cursor",
          served: "composer-2.5",
          status: 200,
          ttft: 1420,
        })}\n`,
      );
      const found = readLastMagpieRoute(tmpDir, {
        sessionId: "sess-1",
        modelId: "group/team-scout",
        now,
      });
      expect(found?.served).toBe("composer-2.5");
      expect(found?.ttft).toBe(1420);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows the routed upstream model directly in magpie.telemetry status text and refreshes status", async () => {
    expect(formatServedModelShort("cursor/composer-2.5")).toBe("composer-2.5");
    expect(formatServedModelShort("anthropic/claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(formatServedModelShort("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-status-"));
    try {
      const kernel = createKernel({
        pluginsConfig: {
          plugins: [
            {
              id: "models-magpie",
              config: { baseUrl: "http://127.0.0.1:3425/v1" },
            },
          ],
        },
      });
      kernel.services.register("secrets", {
        get: async () => undefined,
      });

      const sessions = new Map<
        string,
        {
          id: string;
          runtimeSessionId?: string;
          model?: { id: string; provider?: string };
          servedModel?: { id: string; via: string };
        }
      >([
        [
          "s-group",
          {
            id: "s-group",
            runtimeSessionId: "rt-group",
            model: { provider: "magpie", id: "group/team-scout" },
          },
        ],
        [
          "s-direct",
          {
            id: "s-direct",
            runtimeSessionId: "rt-direct",
            model: { provider: "magpie", id: "cursor/composer-2.5" },
          },
        ],
        [
          "s-restored",
          {
            id: "s-restored",
            model: { provider: "magpie", id: "group/team-chore" },
            servedModel: { id: "devin/swe-2-1", via: "group/team-chore" },
          },
        ],
      ]);

      const scheduled: string[] = [];

      const plugin = createModelsMagpiePlugin({
        probePorts: [],
        configDir: tmpDir,
        routeLogDelayMs: 10,
      });
      kernel.register(plugin);
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();

      // Register sessions & status AFTER plugin activation to verify lazy lookup.
      kernel.services.register("sessions", {
        getSession: (id: string) => sessions.get(id),
      });
      kernel.services.register("status", {
        scheduleEmit: (sessionId: string) => {
          scheduled.push(sessionId);
        },
      });

      const contributors = kernel.contributions.getAll<StatusItemContributor>(
        STATUS_CONTRIBUTION_POINT,
      );
      const telemetry = contributors.find((c) => c.id === "magpie.telemetry");
      expect(telemetry).toBeDefined();

      // 1. Before any TTFT / route log, nothing is shown for the group session.
      expect(
        await telemetry!.provide({ sessionId: "s-group", cwd: "/tmp", runtimeId: "pi" }),
      ).toBeNull();

      // 2. When model.resolved + first token arrive via kernel.events,
      //    status triggers scheduleEmit, keeps status text focused on pure TTFT telemetry,
      //    and preserves full upstream attribution in the tooltip.
      kernel.events.emit("session.user_prompt", { sessionId: "s-group" });
      kernel.events.emit("session.event", {
        sessionId: "s-group",
        event: {
          type: "model.resolved",
          via: "group/team-scout",
          servedModel: "cursor/composer-2.5",
        },
      });
      kernel.events.emit("session.event", {
        sessionId: "s-group",
        event: { type: "text.delta", text: "OK" },
      });
      expect(scheduled).toContain("s-group");

      const item = (await telemetry!.provide({ sessionId: "s-group", cwd: "/tmp", runtimeId: "pi" })) as StatusItem | null;
      expect(item?.text).toMatch(/^\d+ms$|^\d+\.\ds$/);
      expect(item?.tooltip).toContain("Served by: cursor/composer-2.5");

      // 3. Restored session with TTFT falls back to persisted SessionSummary.servedModel in tooltip.
      kernel.events.emit("session.user_prompt", { sessionId: "s-restored" });
      kernel.events.emit("session.event", {
        sessionId: "s-restored",
        event: { type: "text.delta", text: "Hi" },
      });
      const restoredItem = (await telemetry!.provide({
        sessionId: "s-restored",
        cwd: "/tmp", runtimeId: "pi",
      })) as StatusItem | null;
      expect(restoredItem?.text).toMatch(/^\d+ms$|^\d+\.\ds$/);
      expect(restoredItem?.tooltip).toContain("Served by: devin/swe-2-1");

      // 4. Direct non-group model with no TTFT returns null.
      kernel.events.emit("session.event", {
        sessionId: "s-direct",
        event: {
          type: "model.resolved",
          via: "cursor/composer-2.5",
          servedModel: "cursor/composer-2.5",
        },
      });
      expect(
        await telemetry!.provide({ sessionId: "s-direct", cwd: "/tmp", runtimeId: "pi" }),
      ).toBeNull();

      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("adapts multi-channel magpie quotas, reset credits, pools, and balances via official CLI and ModelProvider.getUsage", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-usage-"));
    try {
      // 1. Pool-aware lookup for agy-cli (Claude vs Gemini) via `magpie quota --json`
      const agyCliJson = JSON.stringify([
        {
          provider: "agy-cli",
          plan: "Google AI Ultra",
          windows: [
            { name: "5 hours", used: 65, pool: "Gemini", resetsAt: "2026-12-05T14:00:00Z" },
            { name: "5 hours", used: 10, pool: "Claude & GPT", resetsAt: "2026-12-05T15:00:00Z" },
          ],
        },
      ]);
      const agyClaude = parseMagpieQuotaCliOutput(agyCliJson, "agy-cli", {
        modelId: "agy-cli/claude-sonnet-5-5",
      });
      expect(agyClaude?.windows).toHaveLength(2);
      expect(agyClaude?.windows[0]?.pool).toBe("Claude & GPT");
      expect(agyClaude?.windows[0]?.remainingPercent).toBe(90);
      expect(agyClaude?.windows[1]?.pool).toBe("Gemini");
      expect(agyClaude?.windows[1]?.remainingPercent).toBe(35);
      const agyGemini = parseMagpieQuotaCliOutput(agyCliJson, "agy-cli", {
        modelId: "agy-cli/gemini-4-neon",
      });
      expect(agyGemini?.windows[0]?.pool).toBe("Gemini");
      expect(agyGemini?.windows[0]?.remainingPercent).toBe(35);

      // 2. Balance-only provider (sub2api wallet)
      const sub2 = parseMagpieQuotaCliOutput(
        JSON.stringify([
          {
            provider: "sub2api",
            plan: "钱包余额",
            balance: "$42.50",
            windows: [],
          },
        ]),
        "sub2api",
      );
      expect(sub2?.windows).toEqual([]);
      expect(sub2?.balance?.display).toBe("$42.50");

      // 3. Named-bucket fallback (cursor)
      const cursorReport = parseMagpieQuotaCliOutput(
        JSON.stringify([
          {
            provider: "cursor",
            plan: "Free",
            windows: [
              { name: "Cursor Models", used: 40, resetsAt: "2027-01-04T22:10:00Z" },
              { name: "Free usage", used: 0, display: "+$1.04 on us", text: true, aside: true },
            ],
          },
        ]),
        "cursor",
      );
      expect(cursorReport?.windows[0]?.id).toBe("Cursor Models");
      expect(cursorReport?.windows[0]?.remainingPercent).toBe(60);

      // 4. Via ModelProvider.getUsage: uses official CLI quotaFetcher with
      //    non-blocking background cache and strict routing-group attribution
      const cliOutput = JSON.stringify([
        {
          provider: "codex",
          plan: "Pro",
          user: "primary@example.com",
          balance: "60551.98 credits",
          last: true,
          resets: {
            count: 2,
            until: "2026-12-12T22:39:30Z",
            each: [
              { id: "rc-1", until: "2026-12-12T22:39:30Z" },
              { id: "rc-2", until: "2026-12-26T06:14:19Z" },
            ],
          },
          windows: [
            { name: "5 hours", used: 32, remaining: 68, resetsAt: "2026-12-05T12:00:00Z" },
          ],
          readAt: "2026-12-05T10:00:00Z",
        },
        {
          provider: "codex",
          plan: "Free",
          user: "backup@example.com",
          windows: [{ name: "30 days", used: 10, remaining: 90 }],
          readAt: "2026-12-05T10:00:00Z",
        },
      ]);
      const parsedCli = parseMagpieQuotaCliOutput(
        `2026/12/05 plugin: host starts\n${cliOutput}`,
        "codex",
      );
      expect(parsedCli?.plan).toBe("Pro");
      expect(parsedCli?.windows[0]?.remainingPercent).toBe(68);
      expect(parsedCli?.resetCredits?.availableCount).toBe(2);
      expect(parsedCli?.accounts).toHaveLength(2);
      expect(parsedCli?.accounts?.[0]?.active).toBe(true);

      // Pool-prefixed window names like `Gemini · 7 days` / `Gemini · 5 hours`
      // normalize to `5h` and `7d` (sorted 5h first) without duplicating the pool name.
      const nativeAgyParsed = parseMagpieQuotaCliOutput(
        JSON.stringify([
          {
            provider: "native-agy",
            name: "Antigravity（官方 CLI）",
            plan: "Google AI Ultra",
            windows: [
              { name: "Gemini · 7 days", used: 54, remaining: 46, pool: "Gemini" },
              { name: "Gemini · 5 hours", used: 23, remaining: 77, pool: "Gemini" },
            ],
          },
        ]),
        "native-agy",
        { modelId: "native-agy/gemini-4-neon" },
      );
      expect(nativeAgyParsed?.accountLabel).toBe("Antigravity（官方 CLI）");
      expect(
        nativeAgyParsed?.windows.map((w) => [w.id, w.label, w.pool, w.remainingPercent]),
      ).toEqual([
        ["5h", "5 hours", "Gemini", 77],
        ["7d", "7 days", "Gemini", 46],
      ]);

      let fetchCalls = 0;
      const kernel = createKernel({
        pluginsConfig: {
          plugins: [{ id: "models-magpie", config: { baseUrl: "http://127.0.0.1:3425/v1" } }],
        },
      });
      kernel.services.register("secrets", { get: async () => undefined });
      const plugin = createModelsMagpiePlugin({
        probePorts: [],
        configDir: tmpDir,
        quotaFetcher: async (providerKey, opts) => {
          fetchCalls++;
          return parseMagpieQuotaCliOutput(cliOutput, providerKey, opts) ?? null;
        },
      });
      kernel.register(plugin);
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();

      const provider = kernel.contributions
        .getAll<ModelProvider>("model.provider")
        .find((p) => p.id === "magpie");
      expect(provider?.getUsage).toBeTypeOf("function");

      // Group model before answering -> null (never pulls unrelated account)
      expect(
        await provider!.getUsage!({ sessionId: "s1", modelId: "group/team-coder" }),
      ).toBeNull();
      expect(fetchCalls).toBe(0);
      // Group model after answering via codex -> codex usage report
      const groupUsage = await provider!.getUsage!({
        sessionId: "s1",
        modelId: "group/team-coder",
        servedModelId: "codex/gpt-5.4",
      });
      expect(groupUsage?.plan).toBe("Pro");
      expect(groupUsage?.resetCredits?.availableCount).toBe(2);
      expect(fetchCalls).toBe(1);
      // Direct model hits in-memory cache without re-invoking CLI
      const directUsage = await provider!.getUsage!({
        sessionId: "s2",
        modelId: "codex/gpt-5.4",
      });
      expect(directUsage?.windows[0]?.remainingPercent).toBe(68);
      expect(fetchCalls).toBe(1);
      // Explicit forceRefresh bypasses cache and re-fetches via CLI
      await provider!.getUsage!({
        sessionId: "s2",
        modelId: "codex/gpt-5.4",
        forceRefresh: true,
      });
      expect(fetchCalls).toBe(2);

      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges same-pin multi-kind quota entries (plan + balance) into one account and formats amount/limit display", () => {
    const planEntry = {
      provider: "ollama-cloud",
      name: "Ollama Cloud",
      kind: "plan",
      windows: [
        {
          name: "Month",
          used: 2.77105,
          remaining: 97.22895,
          resetsAt: "2027-01-18T00:46:52Z",
          amount: 1.66263,
          limit: 60,
          unit: "USD",
        },
      ],
      readAt: "2026-12-18T14:42:00.930264+08:00",
      lastServedAt: "2026-12-18T06:42:01.617655Z",
      last: true,
      pin: "ollama-cloud/f4638db89b",
    };
    const balanceEntry = {
      provider: "ollama-cloud",
      name: "Ollama Cloud",
      kind: "balance",
      windows: [],
      balance: "$0.00",
      readAt: "2026-12-18T14:42:01.100000+08:00",
      lastServedAt: "2026-12-18T06:42:01.617655Z",
      last: true,
      pin: "ollama-cloud/f4638db89b",
    };

    // Works regardless of whether plan or balance appears first in CLI output.
    for (const entries of [
      [planEntry, balanceEntry],
      [balanceEntry, planEntry],
    ]) {
      const report = parseMagpieQuotaCliOutput(
        JSON.stringify(entries),
        "ollama-cloud",
      );
      expect(report).toBeDefined();
      expect(report?.accountLabel).toBe("Ollama Cloud");
      expect(report?.accounts).toBeUndefined();
      expect(report?.balance?.display).toBe("$0.00");
      expect(report?.fetchedAt).toBe(Date.parse(balanceEntry.readAt));
      expect(report?.windows).toHaveLength(1);
      expect(report?.windows[0]).toMatchObject({
        id: "mo",
        label: "Month",
        usedPercent: 2.77105,
        remainingPercent: 97.22895,
        display: "$1.66 / $60.00",
      });
    }

    // Multiple distinct pins each split into plan + balance collapse to 2 unique accounts.
    const multiAccountReport = parseMagpieQuotaCliOutput(
      JSON.stringify([
        {
          provider: "ollama-cloud",
          name: "Ollama Cloud",
          kind: "balance",
          windows: [],
          balance: "$0.00",
          last: true,
          lastServedAt: "2026-12-18T06:42:01Z",
          readAt: "2026-12-18T06:42:02Z",
          pin: "ollama-cloud/aaa111",
        },
        {
          provider: "ollama-cloud",
          name: "Ollama Cloud",
          kind: "plan",
          windows: [
            { name: "Month", used: 10, remaining: 90, amount: 6, limit: 60, unit: "USD" },
          ],
          last: true,
          lastServedAt: "2026-12-18T06:42:01Z",
          readAt: "2026-12-18T06:42:01Z",
          pin: "ollama-cloud/aaa111",
        },
        {
          provider: "ollama-cloud",
          name: "Ollama Cloud",
          kind: "plan",
          windows: [
            { name: "Month", used: 40, remaining: 60, amount: 6179, limit: 50000, unit: "credits" },
          ],
          lastServedAt: "2026-12-18T05:00:00Z",
          readAt: "2026-12-18T06:42:01Z",
          pin: "ollama-cloud/bbb222",
        },
        {
          provider: "ollama-cloud",
          name: "Ollama Cloud",
          kind: "balance",
          windows: [],
          balance: "$12.50",
          lastServedAt: "2026-12-18T05:00:00Z",
          readAt: "2026-12-18T06:42:02Z",
          pin: "ollama-cloud/bbb222",
        },
      ]),
      "ollama-cloud",
    );
    expect(multiAccountReport?.accounts).toHaveLength(2);
    expect(multiAccountReport?.accounts?.[0]?.id).toBe("ollama-cloud/aaa111");
    expect(multiAccountReport?.accounts?.[0]?.active).toBe(true);
    expect(multiAccountReport?.accounts?.[0]?.balance?.display).toBe("$0.00");
    expect(multiAccountReport?.accounts?.[0]?.windows[0]?.display).toBe("$6.00 / $60.00");
    expect(multiAccountReport?.accounts?.[1]?.id).toBe("ollama-cloud/bbb222");
    expect(multiAccountReport?.accounts?.[1]?.active).toBe(false);
    expect(multiAccountReport?.accounts?.[1]?.balance?.display).toBe("$12.50");
    expect(multiAccountReport?.accounts?.[1]?.windows[0]?.display).toBe("6,179 / 50,000 credits");
  });

  it("honors gateway-declared api/protocol on semantic routing groups when apiOverride is empty", async () => {
    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "models-magpie",
            config: { baseUrl: "http://127.0.0.1:3425/v1" },
          },
        ],
      },
    });
    kernel.services.register("secrets", {
      get: async () => "mgp-test-key",
    });
    const plugin = createModelsMagpiePlugin({
      probePorts: [],
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "group/team-coder-high",
                display_name: "编码·复杂",
                api: "anthropic-messages",
                owned_by: "routing",
                context_window: 1_000_000,
              },
              {
                id: "group/team-scout",
                display_name: "检索",
                owned_by: "routing",
                context_window: 262_000,
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        )) as unknown as typeof fetch,
    });
    kernel.register(plugin);
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    const provider = kernel.contributions
      .getAll<ModelProvider>("model.provider")
      .find((p) => p.id === "magpie");
    const models = await provider!.listModels!();
    expect(
      models.find((m) => m.id === "group/team-coder-high")?.api,
    ).toBe("anthropic-messages");
    expect(models.find((m) => m.id === "group/team-scout")?.api).toBe(
      "openai-completions",
    );

    await kernel.dispose();
  });

  it("prefers explicit servedModelId and session.servedModel over stale lastServedBySession", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-served-"));
    try {
      const requestedKeys: Array<{ providerKey: string; modelId?: string }> = [];
      let currentSession: {
        id: string;
        model: { provider: string; id: string };
        servedModel?: { id: string; via?: string };
      } = {
        id: "s1",
        model: { provider: "magpie", id: "group/deepseek-v4.1-flash" },
        servedModel: {
          id: "devin/deepseek-v4-1-flash-1017",
          via: "group/deepseek-v4.1-flash",
        },
      };

      const kernel = createKernel({
        pluginsConfig: {
          plugins: [
            {
              id: "models-magpie",
              config: { baseUrl: "http://127.0.0.1:3425/v1" },
            },
          ],
        },
      });
      kernel.services.register("secrets", { get: async () => undefined });
      kernel.services.register("sessions", {
        getSession: (id: string) => (id === "s1" ? currentSession : undefined),
      });

      const plugin = createModelsMagpiePlugin({
        probePorts: [],
        configDir: tmpDir,
        quotaFetcher: async (providerKey, opts) => {
          requestedKeys.push({ providerKey, modelId: opts?.modelId });
          return {
            provider: providerKey,
            fetchedAt: Date.now(),
            plan: providerKey === "devin" ? "Devin Pro" : "Design Plan Go",
            windows: [
              {
                id: "7d",
                usedPercent: providerKey === "devin" ? 12 : 100,
                remainingPercent: providerKey === "devin" ? 88 : 0,
              },
            ],
          };
        },
      });
      kernel.register(plugin);
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();

      // Pollute plugin in-memory lastServedBySession with a stale upstream for the same group
      kernel.events.emit("session.event", {
        sessionId: "s1",
        event: {
          type: "model.resolved",
          servedModel: "opencode/deepseek-v4.1-flash",
          via: "group/deepseek-v4.1-flash",
        },
      });
      // Seed TTFT so magpie.telemetry contributor produces a status item
      kernel.events.emit("session.user_prompt", { sessionId: "s1" });
      kernel.events.emit("session.event", {
        sessionId: "s1",
        event: { type: "text.delta" },
      });

      const provider = kernel.contributions
        .getAll<ModelProvider>("model.provider")
        .find((p) => p.id === "magpie");
      expect(provider?.getUsage).toBeTypeOf("function");

      // 1) Explicit servedModelId wins over stale lastServedBySession
      const reportExplicit = await provider!.getUsage!({
        sessionId: "s1",
        modelId: "group/deepseek-v4.1-flash",
        servedModelId: "devin/deepseek-v4-1-flash-1017",
      });
      expect(reportExplicit?.provider).toBe("devin");
      expect(reportExplicit?.plan).toBe("Devin Pro");
      expect(requestedKeys[0]).toEqual({
        providerKey: "devin",
        modelId: "devin/deepseek-v4-1-flash-1017",
      });

      // 2) Without explicit servedModelId, session.servedModel still wins over stale lastServedBySession
      const reportPersisted = await provider!.getUsage!({
        sessionId: "s1",
        modelId: "group/deepseek-v4.1-flash",
      });
      expect(reportPersisted?.provider).toBe("devin");

      // 3) Telemetry status tooltip also aligns with session.servedModel
      const telemetry = kernel.contributions
        .getAll<StatusItemContributor>(STATUS_CONTRIBUTION_POINT)
        .find((c) => c.id === "magpie.telemetry");
      const statusItem = (await telemetry?.provide({ sessionId: "s1", cwd: "/tmp", runtimeId: "pi" })) as StatusItem | null;
      expect(statusItem?.tooltip).toContain("devin/deepseek-v4-1-flash-1017");

      // 4) Fallback: when both explicit servedModelId and session.servedModel are absent, use lastServedBySession
      currentSession = {
        id: "s1",
        model: { provider: "magpie", id: "group/deepseek-v4.1-flash" },
      };
      const reportFallback = await provider!.getUsage!({
        sessionId: "s1",
        modelId: "group/deepseek-v4.1-flash",
      });
      expect(reportFallback?.provider).toBe("opencode");
      expect(reportFallback?.plan).toBe("Design Plan Go");

      await kernel.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("clamps inflated gateway max_output_tokens while preserving legitimate limits", async () => {
    // Direct pure-function assertions
    expect(sanitizeMagpieMaxOutputTokens(1_000_000, 1_000_000)).toBe(65_536);
    expect(sanitizeMagpieMaxOutputTokens(262_144, 262_144)).toBe(65_536);
    expect(sanitizeMagpieMaxOutputTokens(4_194_304, 4_194_304)).toBe(65_536);
    expect(sanitizeMagpieMaxOutputTokens(1_000_000, 1_048_576)).toBe(65_536);
    expect(sanitizeMagpieMaxOutputTokens(128_000, 1_000_000)).toBe(128_000);
    expect(sanitizeMagpieMaxOutputTokens(65_536, 1_000_000)).toBe(65_536);
    expect(sanitizeMagpieMaxOutputTokens(16_000, 16_000)).toBe(16_000);
    expect(sanitizeMagpieMaxOutputTokens(undefined, 1_000_000)).toBeUndefined();
    expect(sanitizeMagpieMaxOutputTokens(0, 1_000_000)).toBeUndefined();

    // End-to-end /v1/models mapping via plugin
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "group/team-coder-high",
              context_window: 1_000_000,
              max_output_tokens: 1_000_000,
            },
            {
              id: "group/team-qa",
              context_window: 262_144,
              max_output_tokens: 262_144,
            },
            {
              id: "group/team-memory",
              context_window: 4_194_304,
              max_output_tokens: 4_194_304,
            },
            {
              id: "group/gemini-1m",
              context_window: 1_048_576,
              max_output_tokens: 1_000_000,
            },
            {
              id: "group/claude-opus-5-5",
              context_window: 1_000_000,
              max_output_tokens: 128_000,
            },
            {
              id: "devin/swe-2-1",
              context_window: 200_000,
              max_output_tokens: 65_536,
            },
            {
              id: "local/small-16k",
              context_window: 16_000,
              max_output_tokens: 16_000,
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );

    const kernel = createKernel();
    kernel.services.register("secrets", {
      get: async (ref: string) =>
        ref === "secret://magpie" ? "mg-key-mira" : undefined,
    });
    kernel.register(
      createModelsMagpiePlugin({
        fetchImpl: fetchMock,
        probePorts: [3425],
      }),
    );
    kernel.setPluginEnabled("models-magpie", true);
    await kernel.reconcile();

    try {
      const provider = kernel.contributions.getAll<ModelProvider>("model.provider")[0];
      expect(provider).toBeDefined();
      const models = await provider!.listModels!();
      const byId = new Map(models.map((m) => [m.id, m]));
      expect(byId.get("group/team-coder-high")?.maxOutputTokens).toBe(65_536);
      expect(byId.get("group/team-qa")?.maxOutputTokens).toBe(65_536);
      expect(byId.get("group/team-memory")?.maxOutputTokens).toBe(65_536);
      expect(byId.get("group/gemini-1m")?.maxOutputTokens).toBe(65_536);
      expect(byId.get("group/claude-opus-5-5")?.maxOutputTokens).toBe(128_000);
      expect(byId.get("devin/swe-2-1")?.maxOutputTokens).toBe(65_536);
      expect(byId.get("local/small-16k")?.maxOutputTokens).toBe(16_000);
    } finally {
      await kernel.dispose();
    }
  });

  it("resolves routing groups from config as primary source even with empty route logs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-group-cfg-"));
    try {
      // No routing/*.jsonl logs exist at all — only providers.json config.
      fs.writeFileSync(
        path.join(tmpDir, "providers.json"),
        JSON.stringify({
          providers: [
            { id: "devin", off: true },
            { id: "sub2api", off: false },
            { id: "native-agy", off: false },
          ],
          groups: [
            {
              id: "team-reviewer",
              members: ["group/gemini-4-neon", "group/claude-opus-5-5"],
              routing: "order",
            },
            {
              id: "gemini-4-neon",
              // devin is off, so native-agy/gemini-4-neon should be chosen
              members: ["devin/gemini-4-neon", "native-agy/gemini-4-neon"],
              routing: "order",
            },
            {
              id: "claude-opus-5-5",
              members: ["sub2api/claude-opus-5-5"],
              routing: "order",
            },
            {
              id: "all-disabled",
              members: ["devin/swe-2-1"],
              routing: "order",
            },
          ],
        }),
        "utf8",
      );

      expect(resolveMagpieGroupTargetFromConfig(tmpDir, "group/team-reviewer")).toBe(
        "native-agy/gemini-4-neon",
      );
      expect(resolveMagpieGroupTargetFromConfig(tmpDir, "group/claude-opus-5-5")).toBe(
        "sub2api/claude-opus-5-5",
      );
      expect(resolveMagpieGroupTargetFromConfig(tmpDir, "group/all-disabled")).toBeUndefined();
      expect(resolveMagpieGroupTargetFromConfig(tmpDir, "group/missing")).toBeUndefined();

      const kernel = createKernel();
      kernel.services.register("secrets", {
        get: async () => undefined,
      });
      kernel.register(
        createModelsMagpiePlugin({
          configDir: tmpDir,
          probePorts: [],
        }),
      );
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();
      try {
        const provider = kernel.contributions.getAll<ModelProvider>("model.provider")[0];
        expect(provider?.resolveModelTarget).toBeDefined();
        expect(await provider!.resolveModelTarget!("group/team-reviewer")).toBe(
          "native-agy/gemini-4-neon",
        );
        expect(await provider!.resolveModelTarget!("group/missing")).toBeUndefined();
      } finally {
        await kernel.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to recent routing log when config lacks the group, and returns undefined when both miss", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-group-fallback-"));
    try {
      const routingDir = path.join(tmpDir, "routing");
      fs.mkdirSync(routingDir, { recursive: true });
      const today = localDayString(new Date());
      fs.writeFileSync(
        path.join(routingDir, `${today}.jsonl`),
        `${JSON.stringify({
          time: new Date().toISOString(),
          model: "group/log-only-reviewer",
          served: "sub2api/claude-sonnet-5-5",
          status: 200,
        })}\n`,
        "utf8",
      );

      const kernel = createKernel();
      kernel.services.register("secrets", {
        get: async () => undefined,
      });
      kernel.register(
        createModelsMagpiePlugin({
          configDir: tmpDir,
          probePorts: [],
        }),
      );
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();
      try {
        const provider = kernel.contributions.getAll<ModelProvider>("model.provider")[0];
        expect(await provider!.resolveModelTarget!("group/log-only-reviewer")).toBe(
          "sub2api/claude-sonnet-5-5",
        );
        expect(await provider!.resolveModelTarget!("group/unknown-everywhere")).toBeUndefined();
      } finally {
        await kernel.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enriches models with upstream provider icons, friendly names, and routing group metadata from local Magpie config", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-magpie-icons-"));
    try {
      const iconsDir = path.join(tmpDir, "icons");
      fs.mkdirSync(iconsDir, { recursive: true });
      const openDesignUrl = "https://open-design.ai/favicon.svg";
      const openDesignSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
      fs.writeFileSync(path.join(iconsDir, "od-logo.svg"), openDesignSvg, "utf8");
      const openDesignHash = crypto
        .createHash("sha256")
        .update(openDesignUrl)
        .digest("hex")
        .slice(0, 32);

      fs.writeFileSync(
        path.join(tmpDir, "plugin-icons.json"),
        JSON.stringify({
          [openDesignHash]: "file:od-logo.svg",
          traversal: "file:../etc/passwd",
        }),
        "utf8",
      );

      fs.writeFileSync(
        path.join(tmpDir, "plugin-providers.json"),
        JSON.stringify([
          {
            id: "opendesign",
            name: "Open Design",
            icon: openDesignUrl,
          },
          {
            id: "sub2api",
            name: "Sub2API",
            icon: "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3C%2Fsvg%3E",
          },
          {
            id: "unsafe-svg",
            name: "Unsafe",
            icon: "data:image/svg+xml,%3Csvg%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E%3C%2Fsvg%3E",
          },
        ]),
        "utf8",
      );

      fs.writeFileSync(
        path.join(tmpDir, "providers.json"),
        JSON.stringify({
          providers: [
            {
              id: "google-ai-studio",
              name: "Google AI Studio",
              preset: "google",
              icon: "gemini-color",
            },
          ],
          groups: [
            {
              id: "team-ops",
              name: "运维",
              note: "运维与部署专用路由组",
            },
          ],
        }),
        "utf8",
      );

      const mockFetch = (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "opendesign/deepseek-v4.1-flash-1214",
                display_name: "DeepSeek V4.1 Flash 1214",
                owned_by: "opendesign",
              },
              {
                id: "sub2api/claude-sonnet-5-5",
                display_name: "Claude Sonnet 5.5",
                magpie_label: "Claude Sonnet 5.5 · Sub2API",
                owned_by: "sub2api",
              },
              {
                id: "google-ai-studio/gemini-4-neon",
                display_name: "Gemini 4 Neon",
                owned_by: "google-ai-studio",
              },
              {
                id: "unsafe-svg/custom-1",
                owned_by: "unsafe-svg",
              },
              {
                id: "group/team-ops",
                owned_by: "routing",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;

      const kernel = createKernel({
        pluginsConfig: {
          plugins: [{ id: "models-magpie", config: { baseUrl: "http://127.0.0.1:3425/v1" } }],
        },
      });
      kernel.services.register("secrets", { get: async () => undefined });
      kernel.register(
        createModelsMagpiePlugin({
          configDir: tmpDir,
          fetchImpl: mockFetch,
          probePorts: [],
        }),
      );
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();
      try {
        const provider = kernel.contributions.getAll<ModelProvider>("model.provider")[0];
        const models = await provider!.listModels!();

        const odModel = models.find((m) => m.id === "opendesign/deepseek-v4.1-flash-1214");
        expect(odModel?.group).toBe("Open Design");
        expect(odModel?.ownerIcon).toBe(
          `data:image/svg+xml;base64,${Buffer.from(openDesignSvg, "utf8").toString("base64")}`,
        );

        const sub2Model = models.find((m) => m.id === "sub2api/claude-sonnet-5-5");
        expect(sub2Model?.group).toBe("Sub2API");
        expect(sub2Model?.ownerIcon?.startsWith("data:image/svg+xml,")).toBe(true);

        const googleModel = models.find((m) => m.id === "google-ai-studio/gemini-4-neon");
        expect(googleModel?.group).toBe("Google AI Studio");
        expect(googleModel?.ownerIcon).toBe("gemini");

        const unsafeModel = models.find((m) => m.id === "unsafe-svg/custom-1");
        expect(unsafeModel?.ownerIcon).toBeUndefined();

        const groupModel = models.find((m) => m.id === "group/team-ops");
        expect(groupModel?.group).toBe("Routing group");
        expect(groupModel?.displayName).toBe("运维");
        expect(groupModel?.description).toBe("运维与部署专用路由组");
        expect(groupModel?.ownerIcon).toBeUndefined();
      } finally {
        await kernel.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("expands order routing groups while preserving pace groups atomically", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-candidates-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "providers.json"),
        JSON.stringify({
          providers: [
            { id: "google-ai-studio", off: true },
            { id: "native-agy", off: false },
            { id: "devin", off: false },
          ],
          groups: [
            {
              id: "team-coder-pro",
              routing: "order",
              members: [
                "group/gemini-4-neon",
                "group/gemini-4-hydrogen",
                "group/deepseek-v4.1-flash",
              ],
            },
            {
              id: "gemini-4-neon",
              routing: "order",
              members: [
                "native-agy/gemini-4-neon",
                "google-ai-studio/models/gemini-4-neon",
                "devin/gemini-4-neon",
              ],
            },
            {
              id: "gemini-4-hydrogen",
              routing: "order",
              members: [
                { id: "native-agy/gemini-4-hydrogen", enabled: true },
                { id: "devin/disabled-member", off: true },
                "devin/gemini-4-hydrogen",
              ],
            },
            {
              id: "deepseek-v4.1-flash",
              routing: "pace",
              members: [
                "mistral-vibe/deepseek-v4-1-flash-1017",
                "opendesign/deepseek-v4.1-flash",
              ],
            },
            {
              id: "cycle-a",
              routing: "order",
              members: ["group/cycle-b", "devin/swe-2-1"],
            },
            {
              id: "cycle-b",
              routing: "order",
              members: ["group/cycle-a"],
            },
          ],
        }),
        "utf8",
      );

      // Order group recursively unfolds nested order groups, skips disabled provider/member,
      // and keeps nested pace group atomic.
      expect(resolveMagpieGroupCandidatesFromConfig(tmpDir, "group/team-coder-pro")).toEqual({
        strategy: "order",
        candidates: [
          "native-agy/gemini-4-neon",
          "devin/gemini-4-neon",
          "native-agy/gemini-4-hydrogen",
          "devin/gemini-4-hydrogen",
          "group/deepseek-v4.1-flash",
        ],
      });

      // Top-level pace group stays atomic.
      expect(resolveMagpieGroupCandidatesFromConfig(tmpDir, "group/deepseek-v4.1-flash")).toEqual({
        strategy: "pace",
        candidates: ["group/deepseek-v4.1-flash"],
      });

      // Cycle-safe expansion still yields concrete members without infinite recursion.
      expect(resolveMagpieGroupCandidatesFromConfig(tmpDir, "group/cycle-a")).toEqual({
        strategy: "order",
        candidates: ["devin/swe-2-1"],
      });

      // Non-group models return undefined.
      expect(resolveMagpieGroupCandidatesFromConfig(tmpDir, "devin/swe-2-1")).toBeUndefined();

      const kernel = createKernel();
      kernel.services.register("secrets", { get: async () => undefined });
      kernel.register(
        createModelsMagpiePlugin({
          configDir: tmpDir,
          probePorts: [],
        }),
      );
      kernel.setPluginEnabled("models-magpie", true);
      await kernel.reconcile();
      try {
        const provider = kernel.contributions.getAll<ModelProvider>("model.provider")[0];
        expect(provider?.resolveModelCandidates).toBeDefined();
        expect(await provider!.resolveModelCandidates!("group/team-coder-pro")).toEqual({
          strategy: "order",
          candidates: [
            "native-agy/gemini-4-neon",
            "devin/gemini-4-neon",
            "native-agy/gemini-4-hydrogen",
            "devin/gemini-4-hydrogen",
            "group/deepseek-v4.1-flash",
          ],
        });
        expect(await provider!.resolveModelCandidates!("group/deepseek-v4.1-flash")).toEqual({
          strategy: "pace",
          candidates: ["group/deepseek-v4.1-flash"],
        });
        expect(await provider!.resolveModelCandidates!("devin/swe-2-1")).toBeUndefined();
      } finally {
        await kernel.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
