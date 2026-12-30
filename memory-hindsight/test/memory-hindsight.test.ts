import { createKernel } from "@mira/kernel";
import {
  MEMORY_PROVIDER_EXTENSION_POINT,
  type MemoryProvider,
} from "@mira/memory-api";
import { describe, expect, it } from "vitest";
import {
  createMemoryHindsightPlugin,
  hindsightBankId,
} from "../src/index.ts";

describe("@mira/plugin-memory-hindsight", () => {
  it("maps bank names compatibly with OMP and calls Hindsight HTTP endpoints", async () => {
    expect(hindsightBankId({ kind: "global" })).toBe("omp-global");
    expect(hindsightBankId({ kind: "project", key: "mira" })).toBe("omp-mira");

    const requests: { url: string; method: string; body?: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });

      if (url.endsWith("/memories") && method === "POST") {
        return new Response(JSON.stringify({ success: true, items_count: 1 }), {
          status: 200,
        });
      }
      if (url.endsWith("/memories/recall") && method === "POST") {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "m-1",
                text: "Mira uses Bun workspaces",
                context: "tech-stack",
                occurred_start: "2026-12-02T00:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/reflect") && method === "POST") {
        return new Response(
          JSON.stringify({ text: "Mira is built on Bun + TypeScript." }),
          { status: 200 },
        );
      }
      if (url.includes("/mental-models") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "mm-1",
                bank_id: "omp-mira",
                name: "project-conventions",
                content: "- Always run bun run check",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/memories/list") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "m-1",
                text: "Mira uses Bun workspaces",
                date: "2026-12-02T00:00:00Z",
              },
            ],
            total: 1,
            limit: 20,
            offset: 0,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/memories/m-1") && method === "PATCH") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const kernel = createKernel();
    kernel.register(
      createMemoryHindsightPlugin({
        apiUrl: "http://127.0.0.1:8888",
        fetchImpl: fakeFetch,
      }),
    );
    kernel.setPluginEnabled("memory-hindsight", true);
    await kernel.reconcile();

    const providers = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    );
    expect(providers).toHaveLength(1);
    const provider = providers[0]!;
    expect(provider.id).toBe("hindsight");
    expect(provider.capabilities).toEqual({
      recall: true,
      reflect: true,
      mentalModels: true,
      dedupe: true,
    });

    const scope = { kind: "project" as const, key: "mira" };
    const signal = new AbortController().signal;

    await provider.retain(scope, [{ content: "Mira uses Bun workspaces" }]);
    const recalled = await provider.recall(scope, "Bun", { limit: 5, signal });
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.content).toBe("Mira uses Bun workspaces");

    const answer = await provider.reflect!(scope, "What runtime?", { signal });
    expect(answer).toContain("Bun + TypeScript");

    const models = await provider.mentalModels!(scope, { signal });
    expect(models).toEqual([
      { name: "project-conventions", body: "- Always run bun run check" },
    ]);

    const listed = await provider.list(scope, { offset: 0, limit: 20 });
    expect(listed).toHaveLength(1);

    await provider.forget(scope, "m-1");

    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /v1/default/banks/omp-mira/memories",
      "POST /v1/default/banks/omp-mira/memories/recall",
      "POST /v1/default/banks/omp-mira/reflect",
      "GET /v1/default/banks/omp-mira/mental-models",
      "GET /v1/default/banks/omp-mira/memories/list",
      "PATCH /v1/default/banks/omp-mira/memories/m-1",
    ]);

    await kernel.dispose();
  });

  it("treats HTTP 404 (uninitialized bank) as empty results for list, recall, mentalModels, reflect, and forget", async () => {
    const fake404Fetch: typeof fetch = async () =>
      new Response(JSON.stringify({ detail: "Bank 'omp-global' not found" }), {
        status: 404,
      });

    const kernel = createKernel();
    kernel.register(
      createMemoryHindsightPlugin({
        apiUrl: "http://127.0.0.1:8888",
        fetchImpl: fake404Fetch,
      }),
    );
    kernel.setPluginEnabled("memory-hindsight", true);
    await kernel.reconcile();

    const provider = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    )[0]!;
    const scope = { kind: "global" as const };
    const signal = new AbortController().signal;

    expect(await provider.list(scope, { offset: 0, limit: 20 })).toEqual([]);
    expect(await provider.recall(scope, "hello", { limit: 5, signal })).toEqual([]);
    expect(await provider.mentalModels!(scope, { signal })).toEqual([]);
    expect(await provider.reflect!(scope, "anything?", { signal })).toBe("");
    await expect(provider.forget(scope, "missing-id")).resolves.toBeUndefined();

    await kernel.dispose();
  });

  it("declares the apiUrl option and the defaults used while active", async () => {
    const kernel = createKernel();
    kernel.register(createMemoryHindsightPlugin());
    kernel.setPluginEnabled("memory-hindsight", true);
    await kernel.reconcile();

    const provider = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    )[0]!;
    expect(provider.options).toMatchObject([
      { key: "apiUrl", type: "url", default: "http://localhost:8888" },
    ]);
    expect(provider.defaults).toEqual({
      scoping: "per-project",
      retainEveryNTurns: 5,
      recallTimeoutMs: 60000,
    });

    await kernel.dispose();
  });

  it("uses the saved apiUrl, then the plugin setting, then the default", async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };
    let saved: string | undefined = "http://saved:9111";
    let setting: string | undefined = "http://setting:9222";

    const addressUsed = async (): Promise<string> => {
      const kernel = createKernel();
      kernel.services.register(
        "memory",
        {
          getProviderOption: (providerId: string, key: string) =>
            providerId === "hindsight" && key === "apiUrl" ? saved : undefined,
        },
        "core",
      );
      kernel.register(createMemoryHindsightPlugin({ fetchImpl: fakeFetch }));
      kernel.setPluginEnabled("memory-hindsight", true);
      if (setting) {
        kernel.setPluginConfig("memory-hindsight", { apiUrl: setting });
      }
      await kernel.reconcile();
      const provider = kernel.contributions.getAll<MemoryProvider>(
        MEMORY_PROVIDER_EXTENSION_POINT,
      )[0]!;
      await provider.list({ kind: "global" }, { offset: 0, limit: 10 });
      await kernel.dispose();
      return new URL(requestedUrls.at(-1)!).origin;
    };

    expect(await addressUsed()).toBe("http://saved:9111");
    saved = undefined;
    expect(await addressUsed()).toBe("http://setting:9222");
    setting = undefined;
    expect(await addressUsed()).toBe("http://localhost:8888");
  });

  it("resolves per-project hindsight apiUrl via scope.rootPath and falls back to global", async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    };

    const kernel = createKernel();
    kernel.services.register(
      "memory",
      {
        getProviderOption(_providerId: string, _key: string, cwd?: string) {
          if (cwd === "/tmp/project-a") return "http://project-a:9111";
          return "http://global-hs:8888";
        },
      },
      "core",
    );
    kernel.register(createMemoryHindsightPlugin({ fetchImpl: fakeFetch }));
    kernel.setPluginEnabled("memory-hindsight", true);
    await kernel.reconcile();

    const provider = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    )[0]!;

    await provider.list(
      { kind: "project", key: "project-a", rootPath: "/tmp/project-a" },
      { offset: 0, limit: 10 },
    );
    await provider.list(
      { kind: "project", key: "project-b", rootPath: "/tmp/project-b" },
      { offset: 0, limit: 10 },
    );
    await provider.list({ kind: "global" }, { offset: 0, limit: 10 });

    expect(requestedUrls[0]).toMatch(/^http:\/\/project-a:9111\//);
    expect(requestedUrls[1]).toMatch(/^http:\/\/global-hs:8888\//);
    expect(requestedUrls[2]).toMatch(/^http:\/\/global-hs:8888\//);

    await kernel.dispose();
  });

  it("exposes English defaults and resolves provider description via ctx.t", async () => {
    let language = "en";
    const kernel = createKernel({ language: () => language });
    const manifest = createMemoryHindsightPlugin();
    expect(manifest.name).toBe("Hindsight Memory");
    expect(manifest.locales?.["zh-CN"]?.name).toBe("Hindsight 记忆");
    expect(manifest.locales?.en?.settings?.apiUrl?.label).toBe("Server URL");
    expect(manifest.locales?.["zh-CN"]?.settings?.apiUrl?.label).toBe("服务地址");

    kernel.register(manifest);
    kernel.setPluginEnabled("memory-hindsight", true);
    await kernel.reconcile();

    const provider = kernel.contributions.getAll<MemoryProvider>(
      MEMORY_PROVIDER_EXTENSION_POINT,
    )[0]!;
    expect(provider.description).toBe(manifest.locales?.en?.messages?.["provider.description"]);
    language = "zh-CN";
    expect(provider.description).toBe(manifest.locales?.["zh-CN"]?.messages?.["provider.description"]);

    await kernel.dispose();
  });
});
