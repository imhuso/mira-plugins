import { createKernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  type ChannelProvider,
  type CommandDefinition,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { createTelegramPlugin } from "../src/index.ts";
import {
  botJoined,
  createFakeTelegram,
  FAKE_BOT_TOKEN,
  FAKE_BOT_USERNAME,
  groupMessage,
} from "./fake-telegram.ts";

const GROUP = "-100500";
const CODE = "RC-12AB34CD";
const MINUTE = 60_000;

// Declared here so the tests also compile against a Mira checkout without group binding.
type GroupBindingProvider = ChannelProvider & {
  readonly groupBinding: {
    command(code: string): string | undefined;
    pendingChanged(pending?: { readonly expiresAt: number }): void;
  };
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(options: { boundTo?: string; readBindings?: () => unknown } = {}) {
  const telegram = createFakeTelegram();
  const storage = new Map<string, unknown>();
  const secrets = new Map([["botToken", FAKE_BOT_TOKEN]]);
  const logged: unknown[] = [];
  const kernel = createKernel({
    pluginsConfig: { preset: "all", plugins: [{ id: "telegram", enabled: true }] },
  });
  kernel.services.register("store", {
    kv: {
      get: async () =>
        options.readBindings
          ? options.readBindings()
          : options.boundTo
            ? {
                telegram: {
                  peerId: options.boundTo,
                  chatType: "group",
                  ownerSenderKeys: ["user:42"],
                },
              }
            : undefined,
    },
  });
  kernel.services.register("app", {
    forPlugin: () => ({
      channels: {
        send: async () => ({ ok: true }),
        emitInbound: (message: unknown) => logged.push(message),
        listMessages: () => [],
        notifyUpdated: () => {},
      },
      views: { invalidate: () => {} },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => void storage.set(key, value),
      },
      secrets: {
        get: async (key: string) => secrets.get(key),
        set: async (key: string, value: string) => void secrets.set(key, value),
        delete: async (key: string) => void secrets.delete(key),
      },
    }),
  });
  kernel.register(createTelegramPlugin({ fetchImpl: telegram.fetchImpl, autoPoll: false }));
  await kernel.reconcile();
  cleanups.push(() => kernel.dispose());

  const provider = kernel.contributions
    .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
    .find((p) => p.id === "telegram") as GroupBindingProvider;
  const pollCommand = kernel.contributions
    .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
    .find((c) => c.id === "telegram.poll")!;
  const events: Array<Record<string, unknown>> = [];
  provider.onInbound?.((event) => void events.push({ ...event }));
  const poll = async (...updates: unknown[]) => {
    telegram.updates.push(...updates);
    expect(await pollCommand.handler({}, {} as never)).toMatchObject({ ok: true });
  };
  return { telegram, provider, events, logged, poll };
}

describe("bind commands in groups", () => {
  it.each([
    `/bind ${CODE}`,
    `/start ${CODE}`,
    `/bind@${FAKE_BOT_USERNAME} ${CODE}`,
    `/start@${FAKE_BOT_USERNAME.toUpperCase()} ${CODE.toLowerCase()}`,
  ])("forwards %s from an unbound group", async (text) => {
    const { events, logged, poll } = await setup();
    await poll(groupMessage(GROUP, text, { message_thread_id: 7, is_topic_message: true }));
    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        peerId: GROUP,
        chatType: "group",
        senderKey: "user:42",
        threadId: "7",
        text,
      }),
    ]);
    expect(logged).toHaveLength(0);
  });

  it.each([
    `/bind@another_bot ${CODE}`,
    "/bind",
    "/bind ABC123",
    `/bind ${CODE}0`,
    `/bind ${CODE} please`,
    `please /bind ${CODE}`,
    `/status ${CODE}`,
    CODE,
    "hello",
    `@${FAKE_BOT_USERNAME} hello`,
  ])("drops %s from an unbound group", async (text) => {
    const { events, logged, poll } = await setup();
    await poll(groupMessage(GROUP, text));
    expect([...events, ...logged]).toHaveLength(0);
  });

  it("reports who really sent the command so Core can refuse it", async () => {
    const { events, poll } = await setup();
    const text = `/bind ${CODE}`;
    await poll(
      groupMessage(GROUP, text, {
        from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
        sender_chat: { id: Number(GROUP), type: "supergroup", title: "Team" },
      }),
      groupMessage(GROUP, text, {
        from: { id: 136817688, is_bot: true, first_name: "Channel" },
        sender_chat: { id: -100900, type: "channel", title: "News" },
      }),
      groupMessage(GROUP, text, { from: { id: 9, is_bot: true, first_name: "Bot" } }),
      groupMessage(GROUP, text, {
        forward_origin: { type: "hidden_user", sender_user_name: "x", date: 1 },
      }),
    );
    expect(events).toMatchObject([
      { senderKey: `anon-admin:${GROUP}` },
      { senderKey: "channel:-100900", senderIsBot: true },
      { senderKey: "user:9", senderIsBot: true },
      { senderKey: "user:42", forwarded: true },
    ]);
  });

  it("builds the group command once the bot username is known", async () => {
    const { provider, poll } = await setup();
    await poll();
    expect(provider.groupBinding.command(CODE)).toBe(`/bind@${FAKE_BOT_USERNAME} ${CODE}`);
  });
});

describe("leaving groups", () => {
  it("stays in a group joined before this connection started", async () => {
    const { telegram, poll } = await setup();
    await poll(botJoined(GROUP, Date.now() - 60 * MINUTE));
    expect(telegram.left()).toEqual([]);
  });

  it("leaves a stranger's group joined while connected", async () => {
    const { telegram, poll } = await setup({ boundTo: "-100999" });
    await poll(botJoined(GROUP, Date.now() + MINUTE));
    expect(telegram.left()).toEqual([GROUP]);
  });

  it("stays only while a bind code is pending and unexpired", async () => {
    const { telegram, provider, poll } = await setup();
    provider.groupBinding.pendingChanged({ expiresAt: Date.now() + 10 * MINUTE });
    await poll(botJoined(GROUP, Date.now() + MINUTE));
    expect(telegram.left()).toEqual([]);

    provider.groupBinding.pendingChanged({ expiresAt: Date.now() - 1 });
    await poll(botJoined("-100501", Date.now() + MINUTE));
    expect(telegram.left()).toEqual(["-100501"]);

    provider.groupBinding.pendingChanged({ expiresAt: Date.now() + 10 * MINUTE });
    provider.groupBinding.pendingChanged(undefined);
    await poll(botJoined("-100502", Date.now() + MINUTE));
    expect(telegram.left()).toEqual(["-100501", "-100502"]);
  });

  it("stays in the bound group, and anywhere while the binding cannot be read", async () => {
    const bound = await setup({ boundTo: GROUP });
    await bound.poll(botJoined(GROUP, Date.now() + MINUTE));
    expect(bound.telegram.left()).toEqual([]);

    const unreadable = await setup({
      readBindings: () => {
        throw new Error("database is locked");
      },
    });
    await unreadable.poll(botJoined(GROUP, Date.now() + MINUTE));
    expect(unreadable.telegram.left()).toEqual([]);
  });
});

describe("group migration", () => {
  const NEW_GROUP = "-100777";

  it("reports the bound group's move and stays in the new supergroup", async () => {
    const { telegram, events, poll } = await setup({ boundTo: GROUP });
    await poll(
      botJoined(NEW_GROUP, Date.now() + MINUTE),
      groupMessage(GROUP, "", { text: undefined, migrate_to_chat_id: Number(NEW_GROUP) }),
    );
    expect(events).toEqual([
      expect.objectContaining({ kind: "peer-migrated", peerId: GROUP, newPeerId: NEW_GROUP }),
    ]);
    expect(telegram.left()).toEqual([]);
  });

  it("ignores a move of any other group", async () => {
    const { events, poll } = await setup({ boundTo: "-100999" });
    await poll(
      groupMessage(NEW_GROUP, "", { text: undefined, migrate_from_chat_id: Number(GROUP) }),
    );
    expect(events).toEqual([]);
  });
});

