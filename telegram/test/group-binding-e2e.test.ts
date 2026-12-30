/**
 * Runs the plugin inside a real Core with a fake Telegram. Needs a Mira checkout with group
 * binding; point MIRA_ROOT at one when `.mira` does not have it yet.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "@mira/app";
import { createKernel } from "@mira/kernel";
import { afterEach, expect, it, vi } from "vitest";
import { createTelegramPlugin } from "../src/index.ts";
import {
  botJoined,
  createFakeTelegram,
  FAKE_BOT_TOKEN,
  FAKE_BOT_USERNAME,
  groupMessage,
} from "./fake-telegram.ts";

const GROUP = "-100500";
const MENTION = `@${FAKE_BOT_USERNAME}`;

interface IntakeEvent {
  readonly text: string;
  readonly peerId: string;
  readonly senderId?: string;
  readonly bindingChatType?: string;
  readonly addressed?: boolean;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
});

it("binds a group the bot joined before its token was saved, then serves its members", async (test) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-telegram-bind-"));
  vi.stubEnv("MIRA_HOME", home);
  const telegram = createFakeTelegram();
  const kv = new Map<string, unknown>();
  const kernel = createKernel({
    pluginsConfig: { preset: "all", plugins: [{ id: "telegram", enabled: true }] },
  });
  kernel.services.register("store", {
    kv: {
      get: async (key: string) => kv.get(key),
      set: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)),
      delete: async (key: string) => kv.delete(key),
      list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)),
    },
    events: {
      append: async (event: object) => ({ seq: 1, id: "ev", timestamp: Date.now(), ...event }),
      read: async () => [],
      deleteFromSeq: async () => 0,
    },
    async close() {},
  });
  // Registered first so nothing falls back to the real keychain.
  const secrets = createSecretService({ backend: new InMemorySecretBackend(), env: {} });
  kernel.services.register("secrets", secrets);
  // Core only hands messages to an intake while the secretary is enabled.
  kernel.contributions.add("secretary", { id: "secretary" }, "secretary");
  const intake: IntakeEvent[] = [];
  kernel.contributions.add(
    "channel.intake",
    {
      id: "fake-intake",
      channelIds: ["telegram"],
      systemPrompt: "intake",
      submitTool: { name: "intake_submit", label: "Submit", description: "Submit" },
      onInbound: (event: IntakeEvent) => {
        intake.push(event);
        return { action: "ignore" };
      },
    },
    "fake-intake",
  );
  const models = new ModelService(kernel, {
    configStore: new MiraConfigStore(path.join(home, "config.yml")),
    secrets,
  });
  const router = new CoreRpcRouter(kernel, new SessionService(kernel), models, undefined, {
    headless: true,
  });
  cleanups.push(async () => {
    await router.dispose();
    await kernel.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await router.waitForHydration();
  kernel.register(createTelegramPlugin({ fetchImpl: telegram.fetchImpl, autoPoll: false }));
  await kernel.reconcile();
  const poll = async (...updates: unknown[]) => {
    telegram.updates.push(...updates);
    expect(await router.dispatch("telegram.poll", {})).toMatchObject({ ok: true });
  };
  const binding = () =>
    (kv.get("remote_control:bindings_v1") as Record<string, unknown> | undefined)?.telegram;

  // The owner invited the bot first and saved the token an hour later.
  const joinedAt = Date.now() - 60 * 60_000;
  expect(await router.dispatch("telegram.setToken", { apiKey: FAKE_BOT_TOKEN })).toMatchObject({
    ok: true,
  });
  await poll(botJoined(GROUP, joinedAt));
  expect(telegram.left()).toEqual([]);

  const pending = (await router.dispatch("remoteControl.bind", { channel: "telegram" })) as {
    readonly code: string;
    readonly groupCommand?: string;
  };
  test.skip(
    !process.env.MIRA_ROOT && pending.groupCommand === undefined,
    "the linked Mira checkout has no group binding; set MIRA_ROOT",
  );
  expect(pending.groupCommand).toBe(`/bind${MENTION} ${pending.code}`);

  // Re-invited while the code is pending: still no leave.
  await poll(botJoined(GROUP, Date.now() + 60_000));
  expect(telegram.left()).toEqual([]);

  await poll(groupMessage(GROUP, pending.groupCommand!));
  expect(binding()).toMatchObject({
    peerId: GROUP,
    chatType: "group",
    ownerSenderKeys: ["user:42"],
  });
  expect(telegram.calls.some((c) => c.method === "createForumTopic")).toBe(false);

  await poll(
    groupMessage(GROUP, `${MENTION} please add dark mode`, {
      from: { id: 555, is_bot: false, first_name: "Member" },
      entities: [{ type: "mention", offset: 0, length: MENTION.length }],
    }),
  );
  await vi.waitFor(() => expect(intake).toHaveLength(1));
  expect(intake[0]).toMatchObject({
    peerId: GROUP,
    senderId: "555",
    bindingChatType: "group",
    addressed: true,
    text: expect.stringContaining("please add dark mode"),
  });
  expect(telegram.left()).toEqual([]);
});
