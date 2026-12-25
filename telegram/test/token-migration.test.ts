import { createKernel } from "@mira/kernel";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { describe, expect, it, vi } from "vitest";
import { createTelegramPlugin, TELEGRAM_LEGACY_SETTING_KEYS } from "../src/index.ts";

const okFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.endsWith("/getMe")) {
    return new Response(
      JSON.stringify({
        ok: true,
        result: { id: 1, is_bot: true, first_name: "Mira", username: "mira_test_bot" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({ ok: true, result: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}) as typeof fetch;

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup(
  config: Record<string, unknown>,
  options?: {
    sharedSecrets?: Map<string, string>;
    storage?: Map<string, unknown>;
    failUnset?: boolean;
  },
) {
  const secrets = new Map<string, string>();
  const storage = options?.storage ?? new Map<string, unknown>();
  const unsetCalls: Array<{ id: string; key: string }> = [];
  const legacyGetCalls: string[] = [];
  const legacyDeleteCalls: string[] = [];
  const sharedSecrets = options?.sharedSecrets;
  const kernel = createKernel({
    pluginsConfig: {
      preset: "all",
      plugins: [{ id: "telegram", enabled: true, config }],
    },
  });
  if (sharedSecrets) {
    kernel.services.register("secrets", {
      async get(ref: string) {
        legacyGetCalls.push(ref);
        return sharedSecrets.get(ref);
      },
      async delete(ref: string) {
        legacyDeleteCalls.push(ref);
        sharedSecrets.delete(ref);
      },
    });
  }
  kernel.services.register("app", {
    forPlugin() {
      return {
        channels: {
          async send() {
            return { ok: true };
          },
          emitInbound(msg: { id: string }) {
            return msg;
          },
          listMessages() {
            return [];
          },
          notifyUpdated() {},
        },
        views: { invalidate() {} },
        storage: {
          async get(k: string) {
            return storage.get(k);
          },
          async set(k: string, v: unknown) {
            storage.set(k, v);
          },
        },
        secrets: {
          async get(k: string) {
            return secrets.get(k);
          },
          async set(k: string, v: string) {
            secrets.set(k, v);
          },
          async delete(k: string) {
            secrets.delete(k);
          },
        },
        commands: {
          async invoke(id: string, input?: Record<string, unknown>) {
            if (id === "plugin.settings.unset") {
              unsetCalls.push({ id: String(input?.id), key: String(input?.key) });
              if (options?.failUnset) {
                throw new Error("unset failed");
              }
            }
            return { ok: true };
          },
        },
      };
    },
  });
  kernel.register(createTelegramPlugin({ fetchImpl: okFetch, autoPoll: false }));
  return { kernel, secrets, storage, unsetCalls, legacyGetCalls, legacyDeleteCalls };
}

describe("telegram legacy token migration", () => {
  it("moves a plaintext botToken into the keychain, marks migrated, and prunes legacy keys", async () => {
    const { kernel, secrets, storage, unsetCalls } = setup({
      botToken: "123:plain_token",
      defaultChatId: "88888",
      enablePolling: true,
    });
    await kernel.reconcile();
    await waitFor(() => unsetCalls.length === 3);

    expect(secrets.get("botToken")).toBe("123:plain_token");
    expect(storage.get("legacyTokenMigrated")).toBe(true);
    expect(unsetCalls.map((c) => c.key).sort()).toEqual(
      [...TELEGRAM_LEGACY_SETTING_KEYS].sort(),
    );
    expect(unsetCalls.every((c) => c.id === "telegram")).toBe(true);
    await kernel.dispose();
  });

  it("strips single-colon secret: prefix before querying legacy secrets service", async () => {
    const shared = new Map([["tg", "456:ref_token"]]);
    const { kernel, secrets, unsetCalls, legacyGetCalls } = setup(
      { botToken: "secret:tg" },
      { sharedSecrets: shared },
    );
    await kernel.reconcile();
    await waitFor(() => unsetCalls.length === 1);

    expect(legacyGetCalls).toEqual(["tg"]);
    expect(secrets.get("botToken")).toBe("456:ref_token");
    expect(unsetCalls).toEqual([{ id: "telegram", key: "botToken" }]);
    await kernel.dispose();
  });

  it("passes secret:// reference directly to legacy secrets service", async () => {
    const shared = new Map([["secret://telegram:botToken", "789:uri_ref_token"]]);
    const { kernel, secrets, unsetCalls, legacyGetCalls, legacyDeleteCalls } = setup(
      { botToken: "secret://telegram:botToken" },
      { sharedSecrets: shared },
    );
    await kernel.reconcile();
    await waitFor(() => unsetCalls.length === 1);

    expect(legacyGetCalls).toEqual(["secret://telegram:botToken"]);
    expect(secrets.get("botToken")).toBe("789:uri_ref_token");
    expect(legacyDeleteCalls).toEqual(["telegram:botToken"]);
    await kernel.dispose();
  });

  it("deletes legacy shared telegram:botToken keychain entry after migration", async () => {
    const shared = new Map([["telegram:botToken", "555:shared_token"]]);
    const { kernel, secrets, storage, legacyDeleteCalls } = setup(
      {},
      { sharedSecrets: shared },
    );
    await kernel.reconcile();
    await waitFor(() => legacyDeleteCalls.length === 1);

    expect(secrets.get("botToken")).toBe("555:shared_token");
    expect(storage.get("legacyTokenMigrated")).toBe(true);
    expect(legacyDeleteCalls).toEqual(["telegram:botToken"]);
    expect(shared.has("telegram:botToken")).toBe(false);
    await kernel.dispose();
  });

  it("does not resurrect legacy token after clearToken on config reload", async () => {
    const shared = new Map([["telegram:botToken", "999:old_token"]]);
    const storage = new Map<string, unknown>();
    const { kernel, secrets } = setup(
      { botToken: "999:old_token" },
      { sharedSecrets: shared, storage },
    );
    await kernel.reconcile();
    await waitFor(() => secrets.get("botToken") === "999:old_token");

    const cmds = kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    const clearCmd = cmds.find((c) => c.id === "telegram.clearToken")!;
    const statusCmd = cmds.find((c) => c.id === "telegram.tokenStatus")!;

    await clearCmd.handler({}, {} as never);
    expect(secrets.get("botToken")).toBeUndefined();
    expect(await statusCmd.handler({}, {} as never)).toMatchObject({
      configured: false,
    });

    // Simulate config update (e.g. changing pollIntervalSeconds) while legacy botToken still sits in config
    kernel.setPluginConfig("telegram", {
      botToken: "999:old_token",
      pollIntervalSeconds: 5,
    });
    await new Promise((r) => setTimeout(r, 50));

    expect(secrets.get("botToken")).toBeUndefined();
    expect(await statusCmd.handler({}, {} as never)).toMatchObject({
      configured: false,
    });
    await kernel.dispose();
  });

  it("logs a warning with only the key name when pruning legacy settings fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { kernel, unsetCalls } = setup(
        { botToken: "123:super_secret_token" },
        { failUnset: true },
      );
      await kernel.reconcile();
      await waitFor(() => unsetCalls.length === 1);
      await new Promise((r) => setTimeout(r, 30));

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(msg).toContain("botToken");
      expect(msg).not.toContain("123:super_secret_token");
      await kernel.dispose();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not call unset when no legacy keys are present", async () => {
    const { kernel, unsetCalls } = setup({});
    await kernel.reconcile();
    await new Promise((r) => setTimeout(r, 50));
    expect(unsetCalls).toEqual([]);
    await kernel.dispose();
  });
});
