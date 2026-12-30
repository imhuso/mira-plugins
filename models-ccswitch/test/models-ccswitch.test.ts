import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
} from "@mira/app";
import { createKernel, definePlugin } from "@mira/kernel";
import { MODEL_PROVIDER_EXTENSION_POINT } from "@mira/model-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverCcSwitchProviders,
  extractLatestClaudeCliModelsFromBuffer,
  importCcSwitchProviders,
} from "../src/ccswitch-import.ts";
import { createModelsCcSwitchPlugin } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCcSwitchDb(dbPath: string): void {
  const req = createRequire(import.meta.url);
  const execSql = (sql: string, insertRows: Array<readonly unknown[]>): void => {
    if ("Bun" in globalThis) {
      const { Database } = req("bun:sqlite") as {
        Database: new (f: string) => {
          exec(s: string): void;
          prepare(s: string): { run(...args: unknown[]): void };
          close(): void;
        };
      };
      const db = new Database(dbPath);
      try {
        db.exec(sql);
        const stmt = db.prepare(
          "INSERT INTO providers (id, app_type, name, category, is_current, sort_index, created_at, settings_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const r of insertRows) stmt.run(...r);
      } finally {
        db.close();
      }
      return;
    }
    const { DatabaseSync } = req("node:sqlite") as {
      DatabaseSync: new (f: string) => {
        exec(s: string): void;
        prepare(s: string): { run(...args: unknown[]): void };
        close(): void;
      };
    };
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
      const stmt = db.prepare(
        "INSERT INTO providers (id, app_type, name, category, is_current, sort_index, created_at, settings_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of insertRows) stmt.run(...r);
    } finally {
      db.close();
    }
  };

  execSql(
    `CREATE TABLE providers (
      id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT,
      is_current BOOLEAN NOT NULL DEFAULT 0,
      sort_index INTEGER,
      created_at INTEGER,
      settings_config TEXT NOT NULL,
      PRIMARY KEY (id, app_type)
    );`,
    [
      [
        "gemini-official",
        "gemini",
        "Google Official",
        "official",
        0,
        0,
        1,
        JSON.stringify({ env: {}, config: {} }),
      ],
      [
        "sub2api-claude",
        "claude",
        "Sub2API",
        null,
        1,
        1,
        2,
        JSON.stringify({
          env: {
            ANTHROPIC_AUTH_TOKEN: "sk-claude-secret-1",
            ANTHROPIC_BASE_URL: "https://sub.example.com/v1",
            ANTHROPIC_MODEL: "claude-sonnet-4-5",
          },
        }),
      ],
      [
        "sub2api-codex",
        "codex",
        "Sub2API",
        null,
        1,
        2,
        3,
        JSON.stringify({
          auth: { OPENAI_API_KEY: "sk-codex-secret-2" },
          config: [
            'model_provider = "custom"',
            'model = "gpt-5.4"',
            "",
            "[model_providers.custom]",
            'name = "Sub2API"',
            'base_url = "https://sub.example.com"',
            'wire_api = "responses"',
          ].join("\n"),
        }),
      ],
      [
        "sub2api-grok",
        "grokbuild",
        "Sub2API",
        "custom",
        1,
        3,
        4,
        JSON.stringify({
          config: [
            "[models]",
            'default = "grok-4.6"',
            "",
            '[model."grok-4.6"]',
            'model = "grok-4.6"',
            'base_url = "https://sub.example.com/v1"',
            'api_backend = "responses"',
            "context_window = 500000",
            'api_key = "sk-grok-secret-3"',
          ].join("\n"),
        }),
      ],
      [
        "fastai-claude",
        "claude",
        "FastAI",
        null,
        0,
        4,
        5,
        JSON.stringify({
          env: {
            ANTHROPIC_AUTH_TOKEN: "sk-fastai-secret-4",
            ANTHROPIC_BASE_URL: "https://fast.example.com",
          },
        }),
      ],
    ],
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ccswitch-import", () => {
  it("returns found: false when cc-switch.db does not exist", () => {
    const dir = makeTempDir("mira-ccswitch-missing-");
    const res = discoverCcSwitchProviders({ homeDir: dir });
    expect(res.found).toBe(false);
    expect(res.providers).toEqual([]);
  });

  it("discovers providers across claude, codex, and grokbuild without leaking raw API keys", () => {
    const dir = makeTempDir("mira-ccswitch-discover-");
    const ccDir = path.join(dir, ".cc-switch");
    fs.mkdirSync(ccDir, { recursive: true });
    const dbPath = path.join(ccDir, "cc-switch.db");
    createCcSwitchDb(dbPath);

    const res = discoverCcSwitchProviders({ homeDir: dir });
    expect(res.found).toBe(true);
    expect(res.dbPath).toBe(dbPath);
    // Empty official placeholder should be filtered out.
    expect(res.providers).toHaveLength(4);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("sk-claude-secret-1");
    expect(serialized).not.toContain("sk-codex-secret-2");
    expect(serialized).not.toContain("sk-grok-secret-3");
    expect(serialized).not.toContain("sk-fastai-secret-4");

    const claude = res.providers.find((p) => p.suggestedId === "ccswitch-claude-sub2api");
    expect(claude).toMatchObject({
      appType: "claude",
      api: "anthropic-messages",
      baseUrl: "https://sub.example.com",
      hasApiKey: true,
      isCurrent: true,
    });
    expect(claude?.models.map((m) => m.id)).toEqual(["claude-sonnet-4-5"]);

    const codex = res.providers.find((p) => p.suggestedId === "ccswitch-codex-sub2api");
    expect(codex).toMatchObject({
      appType: "codex",
      api: "openai-responses",
      baseUrl: "https://sub.example.com/v1",
      hasApiKey: true,
      isCurrent: true,
    });
    expect(codex?.models.map((m) => m.id)).toEqual(["gpt-5.4"]);

    const grok = res.providers.find((p) => p.suggestedId === "ccswitch-grokbuild-sub2api");
    expect(grok).toMatchObject({
      appType: "grokbuild",
      api: "openai-responses",
      baseUrl: "https://sub.example.com/v1",
      hasApiKey: true,
      isCurrent: true,
    });
    expect(grok?.models[0]).toMatchObject({ id: "grok-4.6", contextWindow: 500000 });
  });

  it("imports providers into ModelService, stores secrets securely, and supports skip/overwrite", async () => {
    const dir = makeTempDir("mira-ccswitch-import-");
    const ccDir = path.join(dir, ".cc-switch");
    fs.mkdirSync(ccDir, { recursive: true });
    const dbPath = path.join(ccDir, "cc-switch.db");
    createCcSwitchDb(dbPath);

    const miraDir = path.join(dir, ".mira");
    fs.mkdirSync(miraDir, { recursive: true });
    const configPath = path.join(miraDir, "config.yml");
    const secretBackend = new InMemorySecretBackend();
    const secrets = createSecretService({ backend: secretBackend, env: {} });
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel();
    kernel.services.register("secrets", secrets);
    kernel.services.register("mira.config.store", configStore);
    const modelService = new ModelService(kernel, { configStore, secrets });
    kernel.register(
      definePlugin({
        id: "models-custom",
        name: "Custom Models Stub",
        version: "0.1.0",
        api: "^1",
        builtin: true,
        extensionPoints: [MODEL_PROVIDER_EXTENSION_POINT],
        provides: ["models.custom"],
        apply(ctx) {
          let unsubs: Array<() => void> = [];
          const reload = () => {
            for (const u of unsubs) u();
            unsubs = [];
            for (const entry of configStore.read().models?.providers ?? []) {
              unsubs.push(
                ctx.contribute(MODEL_PROVIDER_EXTENSION_POINT, {
                  id: entry.id,
                  label: entry.label ?? entry.id,
                  api: entry.api,
                  baseUrl: entry.baseUrl,
                  source: "manual",
                  readOnly: false,
                  apiKey: () =>
                    entry.key ? secrets.get(entry.key) : secrets.get(entry.id),
                  ...(entry.models ? { models: entry.models } : {}),
                }),
              );
            }
          };
          reload();
          ctx.provide("models.custom", { reload });
        },
      }),
    );
    await kernel.reconcile();

    try {
      const first = await importCcSwitchProviders(modelService, {
        dbPath,
        currentOnly: true,
      });
      expect(first.imported).toHaveLength(3);
      expect(first.skipped).toHaveLength(0);
      expect(first.errors).toEqual([]);
      expect(await secrets.get("ccswitch-claude-sub2api")).toBe("sk-claude-secret-1");
      expect(await secrets.get("ccswitch-codex-sub2api")).toBe("sk-codex-secret-2");
      expect(await secrets.get("ccswitch-grokbuild-sub2api")).toBe("sk-grok-secret-3");

      // Re-run importing all without overwrite: 3 current skipped, 1 non-current imported.
      const second = await importCcSwitchProviders(modelService, { dbPath });
      expect(second.imported.map((e) => e.id)).toEqual(["ccswitch-claude-fastai"]);
      expect(second.skipped).toHaveLength(3);

      // Re-run with overwrite: updates all 4.
      const third = await importCcSwitchProviders(modelService, {
        dbPath,
        overwrite: true,
      });
      expect(third.updated).toHaveLength(4);
      expect(third.errors).toEqual([]);
    } finally {
      await kernel.dispose();
    }
  });

  it.each([true, false])("syncs from CC Switch on refresh only while the plugin is enabled (%s)", async (enabled) => {
    const dir = makeTempDir("mira-ccswitch-refresh-");
    const dbPath = path.join(dir, "cc-switch.db");
    createCcSwitchDb(dbPath);

    const miraDir = path.join(dir, ".mira");
    fs.mkdirSync(miraDir, { recursive: true });
    const configPath = path.join(miraDir, "config.yml");
    const secretBackend = new InMemorySecretBackend();
    const secrets = createSecretService({ backend: secretBackend, env: {} });
    const configStore = new MiraConfigStore(configPath);
    const kernel = createKernel({
      pluginsConfig: { plugins: [{ id: "models-ccswitch", enabled }] },
    });
    kernel.services.register("secrets", secrets);
    kernel.services.register("mira.config.store", configStore);
    const modelService = new ModelService(kernel, { configStore, secrets });
    kernel.services.register("app", { forPlugin: () => ({ uiLanguage: () => "en" }) });
    kernel.register(
      createModelsCcSwitchPlugin({
        dbPath,
        homeDir: dir,
        claudeCliPath: path.join(dir, "fake-claude.bin"),
      }),
    );
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".claude", "settings.json"),
      JSON.stringify({
        model: "opus",
        modelSettings: {
          "claude-fable-5-1": { effortLevel: "high" },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "fake-claude.bin"),
      "x".repeat(2048) +
        " claude-opus-4-0 claude-opus-5-5 claude-opus-5-6 claude-sonnet-5-5 claude-sonnet-5-6 claude-fable-5-2 claude-haiku-5-5 ",
      "utf8",
    );
    kernel.register(
      definePlugin({
        id: "models-custom",
        name: "Custom Models Stub",
        version: "0.1.0",
        api: "^1",
        builtin: true,
        extensionPoints: [MODEL_PROVIDER_EXTENSION_POINT],
        provides: ["models.custom"],
        apply(ctx) {
          let unsubs: Array<() => void> = [];
          const reload = () => {
            for (const u of unsubs) u();
            unsubs = [];
            for (const entry of configStore.read().models?.providers ?? []) {
              unsubs.push(
                ctx.contribute(MODEL_PROVIDER_EXTENSION_POINT, {
                  id: entry.id,
                  label: entry.label ?? entry.id,
                  api: entry.api,
                  baseUrl: entry.baseUrl,
                  source: "manual",
                  readOnly: false,
                  apiKey: () =>
                    entry.key ? secrets.get(entry.key) : secrets.get(entry.id),
                  ...(entry.models ? { models: entry.models } : {}),
                  listModels: async () => [
                    { id: "claude-remote-only", name: "claude-remote-only", api: entry.api },
                    ...(entry.models ?? []).map((m) => ({ ...m, provider: entry.id })),
                  ],
                }),
              );
            }
          };
          reload();
          ctx.provide("models.custom", { reload });
        },
      }),
    );
    await kernel.reconcile();

    try {
      await importCcSwitchProviders(modelService, {
        dbPath,
        ids: ["ccswitch-claude-sub2api"],
      });

      // User adds a manual model inside Mira.
      const before = (configStore.read().models?.providers ?? []).find(
        (p) => p.id === "ccswitch-claude-sub2api",
      );
      await modelService.updateManualProvider({
        id: "ccswitch-claude-sub2api",
        models: [
          ...(before?.models ?? []),
          { id: "claude-manual-extra", name: "claude-manual-extra", api: "anthropic-messages" },
        ],
      });

      // Later, CC Switch updates the provider's model, baseUrl, and API key.
      const req = createRequire(import.meta.url);
      const updatedCfg = JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: "sk-claude-secret-updated",
          ANTHROPIC_BASE_URL: "https://sub-v2.example.com/v1",
          ANTHROPIC_MODEL: "claude-opus-5-6",
        },
      });
      if ("Bun" in globalThis) {
        const { Database } = req("bun:sqlite") as {
          Database: new (f: string) => {
            prepare(s: string): { run(...args: unknown[]): void };
            close(): void;
          };
        };
        const db = new Database(dbPath);
        try {
          db.prepare(
            "UPDATE providers SET settings_config = ? WHERE id = 'sub2api-claude' AND app_type = 'claude'",
          ).run(updatedCfg);
        } finally {
          db.close();
        }
      } else {
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (f: string) => {
            prepare(s: string): { run(...args: unknown[]): void };
            close(): void;
          };
        };
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare(
            "UPDATE providers SET settings_config = ? WHERE id = 'sub2api-claude' AND app_type = 'claude'",
          ).run(updatedCfg);
        } finally {
          db.close();
        }
      }

      const refreshed = await modelService.refreshProvider("ccswitch-claude-sub2api");
      expect(refreshed.ok).toBe(true);
      if (!enabled) {
        const untouched = (configStore.read().models?.providers ?? []).find(
          (p) => p.id === "ccswitch-claude-sub2api",
        );
        expect(untouched?.baseUrl).toBe("https://sub.example.com");
        expect(kernel.contributions.getEntries("command")).toEqual([]);
        expect(kernel.contributions.getEntries("ui.page")).toEqual([]);
        return;
      }
      // The plugin card and detail view find their page by the owning plugin id.
      expect(
        kernel.contributions
          .getEntries<{ pluginId?: string }>("ui.page")
          .map((entry) => entry.item.pluginId),
      ).toEqual(["models-ccswitch"]);
      expect(await secrets.get("ccswitch-claude-sub2api")).toBe("sk-claude-secret-updated");

      const stored = (configStore.read().models?.providers ?? []).find(
        (p) => p.id === "ccswitch-claude-sub2api",
      );
      expect(stored?.baseUrl).toBe("https://sub-v2.example.com");
      const storedModelIds = (stored?.models ?? []).map((m) => m.id);
      expect(storedModelIds).toContain("claude-opus-5-6");
      expect(storedModelIds).toContain("claude-manual-extra");
      expect(storedModelIds).toContain("claude-sonnet-4-5");

      const listed = await modelService.listModels({ provider: "ccswitch-claude-sub2api" });
      const viewModelIds = listed.map((m) => m.id);
      expect(viewModelIds).toContain("claude-opus-5-6");
      expect(viewModelIds).toContain("claude-sonnet-5-6");
      expect(viewModelIds).toContain("claude-fable-5-2");
      expect(viewModelIds).toContain("claude-fable-5-1");
      expect(viewModelIds).toContain("claude-haiku-5-5");
      expect(viewModelIds).toContain("claude-manual-extra");
      expect(viewModelIds).toContain("claude-remote-only");
      expect(viewModelIds).not.toContain("claude-opus-4-0");
    } finally {
      await kernel.dispose();
    }
  });

  it("extracts only the latest version per Claude model family from CLI binary buffer", () => {
    const buf = Buffer.from(
      "claude-opus-4-0 claude-opus-4-6 claude-opus-5-6 claude-sonnet-4-5-20250929 claude-sonnet-5-6 claude-haiku-4-5 claude-haiku-5-5 claude-fable-5-1 claude-fable-5-2 claude-mythos-5-2",
      "latin1",
    );
    const ids = extractLatestClaudeCliModelsFromBuffer(buf).map((m) => m.id);
    expect(ids).toEqual([
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-mythos-5-2",
      "claude-opus-5-6",
      "claude-sonnet-5-6",
    ]);
  });

  it("localizes manifest and page copy via locales and ctx.t", async () => {
    const manifest = createModelsCcSwitchPlugin();
    expect(manifest.name).toBe("CC Switch Import");
    expect(manifest.locales?.["zh-CN"]?.name).toBe("CC Switch 导入");

    const dir = makeTempDir("mira-ccswitch-i18n-");
    let language = "en";
    const kernel = createKernel({
      language: () => language,
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "models-ccswitch", enabled: true, config: {} }],
      },
    });
    kernel.services.register("app", { forPlugin: () => ({}) });
    kernel.services.register("models", { listProviders: async () => [] });
    kernel.services.register("secrets", { get: async () => undefined });
    kernel.services.register("mira.config.store", { read: () => ({}) });
    kernel.register(
      createModelsCcSwitchPlugin({ dbPath: path.join(dir, "missing-cc-switch.db") }),
    );
    await kernel.reconcile();

    const page = kernel.contributions.getAll<{
      render(ctx: Record<string, unknown>): Promise<{ subtitle?: string }>;
    }>("ui.page")[0]!;
    expect((await page.render({})).subtitle).toBe("Import model services from this computer");
    language = "zh-CN";
    expect((await page.render({})).subtitle).toBe("从本机导入模型服务");

    await kernel.dispose();
  });
});
