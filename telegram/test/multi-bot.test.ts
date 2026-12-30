import { createKernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelInboundEvent,
  type ChannelInboundMessage,
  type ChannelMessageRecord,
  type ChannelProvider,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { FORUM_TOPICS_STORAGE_KEY } from "../src/forum-topics.ts";
import {
  createTelegramPlugin,
  isBotMentionedInEntities,
  TELEGRAM_CHANNEL_ID,
  TELEGRAM_PAGE_ID,
  TELEGRAM_SECOND_CHANNEL_ID,
} from "../src/index.ts";

const TOKEN_1 = "111:token_one_secret";
const TOKEN_2 = "222:token_two_secret";
const GROUP_1 = "-100111";
const GROUP_2 = "-100222";
const FORUM_TOPICS_SECOND_STORAGE_KEY = "forum_topics_v1_2";

interface RecordedRequest {
  readonly token: string;
  readonly method: string;
  readonly body: Record<string, unknown>;
}

interface BotState {
  readonly id: number;
  readonly username: string;
  readonly firstName: string;
  isForum: boolean;
  failNextGetMe?: string;
  failGetUpdates?: string;
  failSendMessage?: string;
  updates: unknown[];
  nextThread: number;
  nextMessage: number;
  getMeGate?: () => Promise<void>;
}

function json(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status === 200 ? { ok: true, result } : result),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createHarness(options: {
  config?: Record<string, unknown>;
  secrets?: Map<string, string>;
  sharedSecrets?: Map<string, string>;
  storage?: Map<string, unknown>;
  bindings?: Record<string, unknown>;
  bots?: Record<string, BotState>;
  autoPoll?: boolean;
  longPollTimeoutSeconds?: number;
}) {
  const secrets = options.secrets ?? new Map<string, string>();
  const sharedSecrets = options.sharedSecrets;
  const storage = options.storage ?? new Map<string, unknown>();
  const bindings = options.bindings ?? {};
  const bots = options.bots ?? {
    [TOKEN_1]: {
      id: 111,
      username: "mira_one_bot",
      firstName: "Mira One",
      isForum: true,
      updates: [],
      nextThread: 100,
      nextMessage: 10,
    },
    [TOKEN_2]: {
      id: 222,
      username: "mira_two_bot",
      firstName: "Mira Two",
      isForum: true,
      updates: [],
      nextThread: 200,
      nextMessage: 20,
    },
  };
  const requests: RecordedRequest[] = [];
  const records: ChannelMessageRecord[] = [];
  const inboundMessages: ChannelInboundMessage[] = [];
  const unsetCalls: Array<{ id: string; key: string }> = [];
  const legacyGetCalls: string[] = [];
  const legacyDeleteCalls: string[] = [];
  const notifiedChannels: string[] = [];
  const invalidatedPages: string[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const match = /\/bot([^/]+)\/([^/?#]+)/.exec(url);
    const token = match?.[1] ?? "";
    const method = match?.[2] ?? "";
    const body =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    requests.push({ token, method, body });

    const bot = bots[token];
    if (!bot) {
      return json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    }

    switch (method) {
      case "getMe":
        if (bot.getMeGate) await bot.getMeGate();
        if (bot.failNextGetMe) {
          return json(
            { ok: false, error_code: 500, description: bot.failNextGetMe },
            500,
          );
        }
        return json({
          id: bot.id,
          is_bot: true,
          first_name: bot.firstName,
          username: bot.username,
        });
      case "getUpdates": {
        if (bot.failGetUpdates) {
          return json(
            { ok: false, error_code: 500, description: bot.failGetUpdates },
            500,
          );
        }
        if ((options.longPollTimeoutSeconds ?? 0) > 0 && bot.updates.length === 0) {
          return new Promise<Response>((resolve) => {
            const onAbort = () => resolve(json([]));
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        const batch = bot.updates;
        bot.updates = [];
        return json(batch);
      }
      case "getChat":
        return json({
          id: Number(body.chat_id),
          type: Number(body.chat_id) < 0 ? "supergroup" : "private",
          ...(bot.isForum ? { is_forum: true } : {}),
        });
      case "getForumTopicIconStickers":
        return json([
          { emoji: "❗", custom_emoji_id: `icon-decision-${bot.id}` },
          { emoji: "🗣", custom_emoji_id: `icon-secretary-${bot.id}` },
          { emoji: "📰", custom_emoji_id: `icon-activity-${bot.id}` },
        ]);
      case "createForumTopic":
        return json({
          message_thread_id: bot.nextThread++,
          name: body.name,
          icon_color: 7322096,
        });
      case "sendMessage":
        if (bot.failSendMessage) {
          return json(
            { ok: false, error_code: 500, description: bot.failSendMessage },
            500,
          );
        }
        return json({
          message_id: bot.nextMessage++,
          date: 1700000000,
          chat: { id: Number(body.chat_id), type: Number(body.chat_id) < 0 ? "supergroup" : "private" },
          text: String(body.text ?? ""),
        });
      default:
        return json(true);
    }
  }) as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      preset: "all",
      plugins: [{ id: "telegram", enabled: true, config: options.config ?? {} }],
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

  kernel.services.register("store", {
    kv: {
      async get(key: string) {
        if (key === "remote_control:bindings_v1") return bindings;
        return undefined;
      },
    },
  });

  kernel.services.register("app", {
    forPlugin() {
      return {
        channels: {
          async send() {
            return { ok: true };
          },
          emitInbound(msg: ChannelInboundMessage) {
            inboundMessages.push(msg);
            const rec: ChannelMessageRecord = {
              id: msg.id,
              channelId: msg.channelId,
              direction: "inbound",
              target: msg.target,
              senderName: msg.senderName,
              text: msg.text,
              timestamp: msg.timestamp,
            };
            records.push(rec);
            return rec;
          },
          listMessages(opts?: { readonly channelId?: string }) {
            return opts?.channelId
              ? records.filter((r) => r.channelId === opts.channelId)
              : records;
          },
          notifyUpdated(channelId?: string) {
            if (channelId) notifiedChannels.push(channelId);
          },
        },
        views: {
          invalidate(pageId?: string) {
            if (pageId) invalidatedPages.push(pageId);
          },
        },
        storage: {
          async get(k: string) {
            return storage.get(k);
          },
          async set(k: string, v: unknown) {
            storage.set(k, structuredClone(v));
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
            }
            return { ok: true };
          },
        },
      };
    },
  });

  kernel.register(
    createTelegramPlugin({
      fetchImpl,
      autoPoll: options.autoPoll ?? false,
      ...(options.longPollTimeoutSeconds !== undefined
        ? { longPollTimeoutSeconds: options.longPollTimeoutSeconds }
        : {}),
    }),
  );

  const getProvider = (id: string) =>
    kernel.contributions
      .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
      .find((p) => p.id === id)!;
  const getPage = (id: string) =>
    kernel.contributions
      .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
      .find((p) => p.id === id)!;
  const getCmd = (id: string) =>
    kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id)!;

  return {
    kernel,
    secrets,
    storage,
    bots,
    requests,
    inboundMessages,
    unsetCalls,
    legacyGetCalls,
    legacyDeleteCalls,
    notifiedChannels,
    invalidatedPages,
    getProvider,
    getPage,
    getCmd,
  };
}

describe("telegram dual-bot channels", () => {
  it("preserves legacy primary bot upgrade behavior and keeps telegram-2 unregistered until enabled", async () => {
    const storage = new Map<string, unknown>([
      ["lastUpdateId", 50],
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP_1]: { decision: 1, secretary: 2, activity: 3 } }],
    ]);
    const h = createHarness({
      config: { botToken: TOKEN_1, defaultChatId: GROUP_1, enablePolling: true },
      sharedSecrets: new Map([["telegram:botToken", TOKEN_1]]),
      storage,
      bindings: {
        telegram: {
          channelId: "telegram",
          peerId: GROUP_1,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
      },
      autoPoll: true,
      longPollTimeoutSeconds: 1,
    });
    await h.kernel.reconcile();
    await waitFor(() => h.unsetCalls.length === 3);
    await waitFor(() =>
      h.requests.some((r) => r.token === TOKEN_1 && r.method === "getUpdates"),
    );

    // By default (enableSecondBot=false and no botToken2), only telegram is registered.
    const channelsBefore = h.kernel.contributions.getAll<ChannelProvider>(
      CHANNEL_CONTRIBUTION_POINT,
    );
    expect(channelsBefore.map((p) => p.id)).toEqual([TELEGRAM_CHANNEL_ID]);
    const cmdsBefore = h.kernel.contributions.getAll<CommandDefinition>(
      COMMAND_CONTRIBUTION_POINT,
    );
    expect(cmdsBefore.some((c) => c.domain === TELEGRAM_SECOND_CHANNEL_ID)).toBe(false);

    // Primary migrated legacy token and kept existing storage keys untouched.
    expect(h.secrets.get("botToken")).toBe(TOKEN_1);
    expect(h.secrets.get("botToken2")).toBeUndefined();
    expect(storage.get("legacyTokenMigrated")).toBe(true);
    expect(storage.get("lastUpdateId")).toBe(50);
    expect(storage.get(FORUM_TOPICS_STORAGE_KEY)).toEqual({
      [GROUP_1]: { decision: 1, secretary: 2, activity: 3 },
    });

    // No extra sidebar/palette page is registered, and telegram.channel hides Telegram 2.
    const pages = h.kernel.contributions.getAll<PluginPageContribution>(
      UI_PAGE_CONTRIBUTION_POINT,
    );
    expect(pages.map((p) => p.id)).toEqual([TELEGRAM_PAGE_ID]);
    const view = await pages[0]!.render({});
    expect(view.blocks.some((b) => b.type === "key-value" && b.title?.includes("Telegram 2"))).toBe(false);
    expect(view.headerActions?.some((a) => a.id.endsWith("-2"))).toBe(false);

    // Config change with enableSecondBot still false leaves telegram-2 unregistered and silent.
    h.kernel.setPluginConfig("telegram", { pollIntervalSeconds: 3 });
    await new Promise((r) => setTimeout(r, 40));
    expect(
      h.kernel.contributions
        .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
        .map((p) => p.id),
    ).toEqual([TELEGRAM_CHANNEL_ID]);
    expect(h.requests.filter((r) => r.token !== TOKEN_1)).toEqual([]);

    // Enabling enableSecondBot registers telegram-2 dynamically without restarting Core.
    h.kernel.setPluginConfig("telegram", { enableSecondBot: true, pollIntervalSeconds: 3 });
    await waitFor(() =>
      h.kernel.contributions
        .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
        .some((p) => p.id === TELEGRAM_SECOND_CHANNEL_ID),
    );
    const p1 = h.getProvider(TELEGRAM_CHANNEL_ID);
    const p2 = h.getProvider(TELEGRAM_SECOND_CHANNEL_ID);
    expect(p1.name).toBe("Telegram");
    expect(p2.name).toBe("Telegram 2");
    expect(p1.name).not.toBe(p2.name);

    const setup2Zh = p2.setup!("zh");
    const setup2En = p2.setup!("en");
    expect(setup2Zh).toMatchObject({
      configured: false,
      saveCommand: "telegram-2.setToken",
      clearCommand: "telegram-2.clearToken",
    });
    expect(setup2En.saveCommand).toBe("telegram-2.setToken");
    expect(setup2Zh.guide).not.toBe(setup2En.guide);
    expect(p2.status().state).toBe("disconnected");
    expect(p2.status().error).toBeUndefined();
    expect(await h.getCmd("telegram-2.tokenStatus").handler({}, {} as never)).toEqual({
      configured: false,
      state: "disconnected",
    });
    // Still zero requests for telegram-2 until a token is saved.
    expect(h.requests.filter((r) => r.token !== TOKEN_1)).toEqual([]);

    await h.kernel.dispose();
  });

  it("hot-disables telegram-2 by stopping polling and preserving token and bindings across restart", async () => {
    const secrets = new Map([["botToken2", TOKEN_2]]);
    const storage = new Map<string, unknown>();
    const bindings = {
      "telegram-2": {
        channelId: "telegram-2",
        peerId: GROUP_2,
        chatType: "group",
        ownerSenderKeys: ["user:42"],
        activeTarget: { kind: "secretary" },
        boundAt: 1700000000000,
      },
    };
    const h = createHarness({
      config: { enableSecondBot: true },
      secrets,
      storage,
      bindings,
      autoPoll: true,
      longPollTimeoutSeconds: 1,
    });
    await h.kernel.reconcile();
    await waitFor(() =>
      h.requests.some((r) => r.token === TOKEN_2 && r.method === "getUpdates"),
    );
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).id).toBe(TELEGRAM_SECOND_CHANNEL_ID);

    // Turning the switch off stops polling and unregisters telegram-2 without deleting token or binding.
    h.kernel.setPluginConfig("telegram", { enableSecondBot: false });
    await waitFor(
      () =>
        !h.kernel.contributions
          .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
          .some((p) => p.id === TELEGRAM_SECOND_CHANNEL_ID),
    );
    expect(
      h.kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .some((c) => c.domain === TELEGRAM_SECOND_CHANNEL_ID),
    ).toBe(false);
    expect(h.secrets.get("botToken2")).toBe(TOKEN_2);
    expect(bindings["telegram-2"].peerId).toBe(GROUP_2);
    expect(storage.get("secondBotDisabled")).toBe(true);
    await h.kernel.dispose();

    // After restart with enableSecondBot omitted/false, the persisted disable flag keeps it off.
    const hRestart = createHarness({
      secrets,
      storage,
      bindings,
      autoPoll: true,
      longPollTimeoutSeconds: 1,
    });
    await hRestart.kernel.reconcile();
    await new Promise((r) => setTimeout(r, 40));
    expect(
      hRestart.kernel.contributions
        .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
        .map((p) => p.id),
    ).toEqual([TELEGRAM_CHANNEL_ID]);
    expect(hRestart.requests).toEqual([]);

    // Re-enabling brings telegram-2 back with the preserved token and resumes polling.
    hRestart.kernel.setPluginConfig("telegram", { enableSecondBot: true });
    await waitFor(() =>
      hRestart.requests.some((r) => r.token === TOKEN_2 && r.method === "getUpdates"),
    );
    expect(storage.get("secondBotDisabled")).toBe(false);
    await hRestart.kernel.dispose();
  });

  it("isolates inbound, outbound, cards, edits, topics, offsets, dedup, clear, profile sync, and quoted bot-id checks", async () => {
    const h = createHarness({
      secrets: new Map([
        ["botToken", TOKEN_1],
        ["botToken2", TOKEN_2],
      ]),
      bindings: {
        telegram: {
          channelId: "telegram",
          peerId: GROUP_1,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
        "telegram-2": {
          channelId: "telegram-2",
          peerId: GROUP_2,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() =>
      h.kernel.contributions
        .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
        .some((p) => p.id === TELEGRAM_SECOND_CHANNEL_ID),
    );

    const p1 = h.getProvider(TELEGRAM_CHANNEL_ID);
    const p2 = h.getProvider(TELEGRAM_SECOND_CHANNEL_ID);
    const events1: ChannelInboundEvent[] = [];
    const events2: ChannelInboundEvent[] = [];
    p1.onInbound!((ev) => {
      events1.push(ev);
    });
    p2.onInbound!((ev) => {
      events2.push(ev);
    });

    // Wait for startup getMe calls to settle on both bots.
    await waitFor(
      () =>
        h.requests.some((r) => r.token === TOKEN_1 && r.method === "getMe") &&
        h.requests.some((r) => r.token === TOKEN_2 && r.method === "getMe"),
    );
    await waitFor(
      () =>
        p1.status().account === "@mira_one_bot" &&
        p2.status().account === "@mira_two_bot",
    );

    // Sync topics independently on both bots.
    const t1 = await p1.syncTopics!(GROUP_1);
    const t2 = await p2.syncTopics!(GROUP_2);
    expect(t1.lanes.map((l) => l.threadId)).toEqual(["100", "101", "102"]);
    expect(t2.lanes.map((l) => l.threadId)).toEqual(["200", "201", "202"]);
    expect(h.storage.get(FORUM_TOPICS_STORAGE_KEY)).toEqual({
      [GROUP_1]: { decision: 100, secretary: 101, activity: 102 },
    });
    expect(h.storage.get(FORUM_TOPICS_SECOND_STORAGE_KEY)).toEqual({
      [GROUP_2]: { decision: 200, secretary: 201, activity: 202 },
    });

    // Send, sendCard, and editCard each route through the matching bot token.
    await p1.send({ target: GROUP_1, text: "msg-1", lane: "activity" });
    await p2.send({ target: GROUP_2, text: "msg-2", lane: "activity" });
    await p1.sendCard!(GROUP_1, { id: "c1", title: "card-1", body: "b", actions: [] }, { lane: "decision" });
    await p2.sendCard!(GROUP_2, { id: "c2", title: "card-2", body: "b", actions: [] }, { lane: "decision" });
    await p1.editCard!(GROUP_1, "10", "edited-1");
    await p2.editCard!(GROUP_2, "20", "edited-2");

    expect(
      h.requests.filter((r) => r.method === "sendMessage" && r.body.text === "msg-1")[0],
    ).toMatchObject({ token: TOKEN_1, body: { message_thread_id: 102 } });
    expect(
      h.requests.filter((r) => r.method === "sendMessage" && r.body.text === "msg-2")[0],
    ).toMatchObject({ token: TOKEN_2, body: { message_thread_id: 202 } });
    expect(
      h.requests.filter((r) => r.method === "editMessageText" && r.body.message_id === 10)[0]?.token,
    ).toBe(TOKEN_1);
    expect(
      h.requests.filter((r) => r.method === "editMessageText" && r.body.message_id === 20)[0]?.token,
    ).toBe(TOKEN_2);

    // Inbound messages, reply quoted checks (own bot id vs other bot id vs msg.quote), offsets, and card dedup.
    const sameCardCallback = (chatId: number, updateId: number) => ({
      update_id: updateId,
      callback_query: {
        id: `cb_${updateId}`,
        from: { id: 42, is_bot: false, first_name: "Owner" },
        chat_instance: "ci",
        message: {
          message_id: 77,
          date: 1700000000,
          chat: { id: chatId, type: "supergroup" },
          text: "card",
          reply_markup: { inline_keyboard: [[{ text: "批准", callback_data: "rc|cx|ok" }]] },
        },
        data: "rc|cx|ok",
      },
    });
    h.bots[TOKEN_1]!.updates = [
      {
        update_id: 10,
        message: {
          message_id: 30,
          date: 1700000000,
          text: "reply to bot 1",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from: { id: 99, is_bot: false, first_name: "Member" },
          reply_to_message: { message_id: 1, from: { id: 111, is_bot: true } },
        },
      },
      sameCardCallback(Number(GROUP_1), 11),
    ];
    h.bots[TOKEN_2]!.updates = [
      {
        update_id: 500,
        message: {
          message_id: 40,
          date: 1700000000,
          text: "@mira_two_bot reply to bot 2",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from: { id: 99, is_bot: false, first_name: "Member" },
          reply_to_message: { message_id: 2, from: { id: 222, is_bot: true } },
        },
      },
      {
        update_id: 501,
        message: {
          message_id: 41,
          date: 1700000000,
          text: "reply to bot 1 seen by bot 2",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from: { id: 99, is_bot: false, first_name: "Member" },
          reply_to_message: { message_id: 3, from: { id: 111, is_bot: true } },
        },
      },
      {
        update_id: 502,
        message: {
          message_id: 42,
          date: 1700000000,
          text: "partial quote of bot 2",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from: { id: 99, is_bot: false, first_name: "Member" },
          reply_to_message: { message_id: 4, from: { id: 222, is_bot: true } },
          quote: { text: "quoted excerpt", position: 0 },
        },
      },
      sameCardCallback(Number(GROUP_2), 503),
    ];

    expect(((await h.getCmd("telegram.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);
    expect(((await h.getCmd("telegram-2.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);

    // Offsets stored independently.
    expect(h.storage.get("lastUpdateId")).toBe(11);
    expect(h.storage.get("lastUpdateId2")).toBe(503);

    // Inbound message record IDs are prefixed separately so histories never collide.
    expect(h.inboundMessages.find((m) => m.channelId === "telegram")?.id).toBe("tg_10_30");
    expect(h.inboundMessages.find((m) => m.channelId === "telegram-2")?.id).toBe("tg2_500_40");

    // When telegram-2 is configured, telegram.channel surfaces its status and actions.
    const pageView = await h.getPage(TELEGRAM_PAGE_ID).render({});
    expect(pageView.blocks.some((b) => b.type === "key-value" && b.title === "Telegram 2 status")).toBe(true);
    expect(pageView.headerActions?.some((a) => a.id === "test-connection-2")).toBe(true);
    expect(pageView.headerActions?.some((a) => a.id === "poll-now-2")).toBe(true);

    // Channel IDs and quoted flags match each bot's own identity.
    expect(events1.every((e) => e.channelId === "telegram")).toBe(true);
    expect(events2.every((e) => e.channelId === "telegram-2")).toBe(true);
    const texts1 = events1.filter((e) => e.kind === "text");
    const texts2 = events2.filter((e) => e.kind === "text");
    expect(texts1[0]).not.toHaveProperty("quoted");
    expect(texts2[0]).toMatchObject({ text: "@mira_two_bot reply to bot 2" });
    expect(texts2[0]).not.toHaveProperty("quoted");
    expect(texts2[1]).toMatchObject({ text: "reply to bot 1 seen by bot 2", quoted: true });
    expect(texts2[2]).toMatchObject({ text: "partial quote of bot 2", quoted: true });

    // Card press dedup is isolated per bot (same message_id 77 on both bots both emit actions).
    expect(events1.filter((e) => e.kind === "action")).toHaveLength(1);
    expect(events2.filter((e) => e.kind === "action")).toHaveLength(1);

    // Profile sync ran for both bots independently.
    expect(h.requests.filter((r) => r.token === TOKEN_1 && r.method === "setMyCommands")).toHaveLength(3);
    expect(h.requests.filter((r) => r.token === TOKEN_2 && r.method === "setMyCommands")).toHaveLength(3);

    // clearChat on bot 2 only clears bot 2's tracked message ids/topics, not bot 1's.
    await p2.clearChat!(GROUP_2);
    expect(
      h.requests.filter((r) => r.token === TOKEN_2 && r.method === "deleteForumTopic"),
    ).toHaveLength(3);
    expect(
      h.requests.filter((r) => r.token === TOKEN_1 && r.method === "deleteForumTopic"),
    ).toHaveLength(0);

    await h.kernel.dispose();
  });

  it("isolates errors, token replacement, and clearToken between the two bots", async () => {
    const sharedSecrets = new Map([["telegram:botToken", TOKEN_1]]);
    const h = createHarness({
      secrets: new Map([
        ["botToken", TOKEN_1],
        ["botToken2", TOKEN_2],
      ]),
      sharedSecrets,
      bindings: {
        telegram: { channelId: "telegram", peerId: "1001", activeTarget: { kind: "secretary" }, boundAt: 1 },
        "telegram-2": { channelId: "telegram-2", peerId: "2002", activeTarget: { kind: "secretary" }, boundAt: 1 },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(
      () =>
        h.getProvider(TELEGRAM_CHANNEL_ID).status().account === "@mira_one_bot" &&
        h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account === "@mira_two_bot",
    );

    // Bot 2 poll and send fail; bot 1 remains connected and unaffected.
    h.bots[TOKEN_2]!.failGetUpdates = "upstream 500";
    h.bots[TOKEN_2]!.failSendMessage = "send 500";
    expect((await h.getCmd("telegram-2.poll").handler({}, {} as never) as { ok: boolean }).ok).toBe(false);
    expect((await h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).send({ target: "2002", text: "x" })).ok).toBe(false);
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().state).toBe("error");
    expect(h.getProvider(TELEGRAM_CHANNEL_ID).status().state).toBe("connected");
    expect((await h.getProvider(TELEGRAM_CHANNEL_ID).send({ target: "1001", text: "ok" })).ok).toBe(true);
    expect(h.getProvider(TELEGRAM_CHANNEL_ID).status().state).toBe("connected");

    // Clearing bot 2 does not clear bot 1 or touch legacy migration state.
    await h.getCmd("telegram-2.clearToken").handler({}, {} as never);
    expect(h.secrets.get("botToken2")).toBeUndefined();
    expect(h.secrets.get("botToken")).toBe(TOKEN_1);
    expect(h.storage.get("legacyTokenMigrated")).toBeUndefined();
    expect(h.legacyDeleteCalls).toEqual([]);
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().state).toBe("disconnected");
    expect(h.getProvider(TELEGRAM_CHANNEL_ID).status().state).toBe("connected");
    expect(h.getProvider(TELEGRAM_CHANNEL_ID).status().account).toBe("@mira_one_bot");

    await h.kernel.dispose();
  });

  it("rejects duplicate tokens or same bot id across channels, including concurrent setToken calls, while allowing rotating the same channel's own token", async () => {
    const TOKEN_1_ROTATED = "111:rotated_secret";
    let releaseGetMe!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGetMe = resolve;
    });
    const h = createHarness({
      config: { enableSecondBot: true },
      bots: {
        [TOKEN_1]: {
          id: 111,
          username: "mira_one_bot",
          firstName: "Mira One",
          isForum: false,
          updates: [],
          nextThread: 100,
          nextMessage: 1,
          getMeGate: () => gate,
        },
        [TOKEN_1_ROTATED]: {
          id: 111,
          username: "mira_one_bot",
          firstName: "Mira One",
          isForum: false,
          updates: [],
          nextThread: 100,
          nextMessage: 1,
        },
        [TOKEN_2]: {
          id: 222,
          username: "mira_two_bot",
          firstName: "Mira Two",
          isForum: false,
          updates: [],
          nextThread: 200,
          nextMessage: 1,
        },
      },
    });
    await h.kernel.reconcile();

    const set1 = h.getCmd("telegram.setToken");
    const set2 = h.getCmd("telegram-2.setToken");

    // Concurrent race on the same token: exactly one succeeds, the other is rejected.
    const race1 = set1.handler({ apiKey: TOKEN_1 }, {} as never) as Promise<{ ok: boolean; message: string }>;
    const race2 = set2.handler({ apiKey: TOKEN_1 }, {} as never) as Promise<{ ok: boolean; message: string }>;
    releaseGetMe();
    const [r1, r2] = await Promise.all([race1, race2]);
    const okResults = [r1, r2].filter((r) => r.ok);
    const badResults = [r1, r2].filter((r) => !r.ok);
    expect(okResults).toHaveLength(1);
    expect(badResults).toHaveLength(1);
    expect(badResults[0]!.message).not.toContain(TOKEN_1);
    expect(badResults[0]!.message).toContain("competing for updates");

    // Ensure channel 1 holds TOKEN_1 and channel 2 is empty for deterministic follow-up checks.
    await h.getCmd("telegram.clearToken").handler({}, {} as never);
    await h.getCmd("telegram-2.clearToken").handler({}, {} as never);
    expect((await set1.handler({ apiKey: TOKEN_1 }, {} as never) as { ok: boolean }).ok).toBe(true);

    // Exact duplicate on telegram-2 rejected without saving or calling getMe.
    const beforeReqs = h.requests.length;
    const dupExact = (await set2.handler({ apiKey: TOKEN_1 }, {} as never)) as {
      ok: boolean;
      message: string;
    };
    expect(dupExact.ok).toBe(false);
    expect(dupExact.message).toContain("Telegram");
    expect(dupExact.message).not.toContain(TOKEN_1);
    expect(h.requests.length).toBe(beforeReqs);
    expect(h.secrets.get("botToken2")).toBeUndefined();
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().state).toBe("disconnected");

    // Rotated token for the same bot id rejected on telegram-2, but allowed on telegram itself.
    const dupId = (await set2.handler({ apiKey: TOKEN_1_ROTATED }, {} as never)) as {
      ok: boolean;
      message: string;
    };
    expect(dupId.ok).toBe(false);
    expect(dupId.message).not.toContain(TOKEN_1_ROTATED);
    expect(h.secrets.get("botToken2")).toBeUndefined();

    const selfRotate = (await set1.handler({ apiKey: TOKEN_1_ROTATED }, {} as never)) as {
      ok: boolean;
    };
    expect(selfRotate.ok).toBe(true);
    expect(h.secrets.get("botToken")).toBe(TOKEN_1_ROTATED);

    // Setting telegram-2 to a distinct bot succeeds; then telegram cannot steal it either.
    expect((await set2.handler({ apiKey: TOKEN_2 }, {} as never) as { ok: boolean }).ok).toBe(true);
    const stealBack = (await set1.handler({ apiKey: TOKEN_2 }, {} as never)) as {
      ok: boolean;
      message: string;
    };
    expect(stealBack.ok).toBe(false);
    expect(stealBack.message).toContain("Telegram 2");
    expect(h.secrets.get("botToken")).toBe(TOKEN_1_ROTATED);

    await h.kernel.dispose();
  });

  it("never creates forum topics on startup, send, sendCard, sendTyping, or clearChat until Core calls syncTopics", async () => {
    const h = createHarness({
      secrets: new Map([["botToken2", TOKEN_2]]),
      bindings: {
        "telegram-2": {
          channelId: "telegram-2",
          peerId: GROUP_2,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(() =>
      h.requests.some((r) => r.token === TOKEN_2 && r.method === "getMe"),
    );

    const p2 = h.getProvider(TELEGRAM_SECOND_CHANNEL_ID);
    await p2.send({ target: GROUP_2, text: "hello group", lane: "secretary" });
    await p2.sendCard!(GROUP_2, { id: "c1", title: "t", body: "b", actions: [] }, { lane: "decision" });
    await p2.sendTyping!(GROUP_2, { lane: "secretary" });
    await p2.clearChat!(GROUP_2);

    expect(h.requests.some((r) => r.method === "createForumTopic")).toBe(false);
    expect(h.requests.some((r) => r.method === "getChat")).toBe(false);
    const sends = h.requests.filter((r) => r.method === "sendMessage");
    expect(sends).toHaveLength(2);
    for (const s of sends) {
      expect(s.body).not.toHaveProperty("message_thread_id");
    }

    // Only an explicit syncTopics creates the three forum topics.
    const view = await p2.syncTopics!(GROUP_2);
    expect(view.mode).toBe("topics");
    expect(h.requests.filter((r) => r.method === "createForumTopic")).toHaveLength(3);

    await h.kernel.dispose();
  });

  it("populates bot account during pollUpdates when bot.init runs before testConnection", async () => {
    const h = createHarness({
      secrets: new Map([["botToken2", TOKEN_2]]),
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    const res = await h.getCmd("telegram-2.poll").handler({}, {} as never);
    expect((res as { ok: boolean }).ok).toBe(true);
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account).toBe("@mira_two_bot");
    expect(h.getPage(TELEGRAM_PAGE_ID).id).toBe("telegram.channel");
    await h.kernel.dispose();
  });

  it("refuses to start polling telegram-2 when keychain already holds the same token as telegram", async () => {
    const h = createHarness({
      secrets: new Map([
        ["botToken", TOKEN_1],
        ["botToken2", TOKEN_1],
      ]),
      autoPoll: true,
      longPollTimeoutSeconds: 1,
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(() => h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().state === "error");
    await waitFor(() =>
      h.requests.some((r) => r.token === TOKEN_1 && r.method === "getUpdates"),
    );

    expect(h.getProvider(TELEGRAM_CHANNEL_ID).status().state).toBe("connected");
    expect(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().error).toContain("competing for updates");
    // Only one polling loop (primary) runs for TOKEN_1; telegram-2 never polls.
    const getUpdatesCalls = h.requests.filter((r) => r.token === TOKEN_1 && r.method === "getUpdates");
    expect(getUpdatesCalls).toHaveLength(1);
    await h.kernel.dispose();
  });

  it("resets update offset when replacing with a different bot id, but preserves it on same-bot rotation", async () => {
    const TOKEN_2_ROTATED = "222:token_two_rotated";
    const TOKEN_3 = "333:token_three_secret";
    const storage = new Map<string, unknown>([["lastUpdateId2", 999]]);
    const h = createHarness({
      secrets: new Map([["botToken2", TOKEN_2]]),
      storage,
      bots: {
        [TOKEN_2]: { id: 222, username: "mira_two_bot", firstName: "Mira Two", isForum: false, updates: [], nextThread: 1, nextMessage: 1 },
        [TOKEN_2_ROTATED]: { id: 222, username: "mira_two_bot", firstName: "Mira Two", isForum: false, updates: [], nextThread: 1, nextMessage: 1 },
        [TOKEN_3]: { id: 333, username: "mira_three_bot", firstName: "Mira Three", isForum: false, updates: [], nextThread: 1, nextMessage: 1 },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    const set2 = h.getCmd("telegram-2.setToken");

    expect(((await set2.handler({ apiKey: TOKEN_2_ROTATED }, {} as never)) as { ok: boolean }).ok).toBe(true);
    expect(storage.get("lastUpdateId2")).toBe(999);

    expect(((await set2.handler({ apiKey: TOKEN_3 }, {} as never)) as { ok: boolean }).ok).toBe(true);
    expect(storage.get("lastUpdateId2")).toBe(0);
    await h.kernel.dispose();
  });

  it("matches the complete bot username without an entity and never a similar handle", () => {
    const mentioned = (text: string, entities?: Parameters<typeof isBotMentionedInEntities>[1]) =>
      isBotMentionedInEntities(text, entities, 111, "mira_one_bot");
    expect(mentioned("@mira_one_bot 通知是怎么实现的")).toBe(true);
    expect(mentioned("请问@Mira_One_Bot，通知是怎么实现的")).toBe(true);
    expect(mentioned("看看 @mira_one_bot.")).toBe(true);

    expect(mentioned("@mira_one_bot2 hi")).toBe(false);
    expect(mentioned("@my_mira_one_bot hi")).toBe(false);
    expect(mentioned("@mira_one hi")).toBe(false);
    expect(mentioned("mira_one_bot hi")).toBe(false);
    expect(mentioned("mail me at a@mira_one_bot")).toBe(false);
    expect(mentioned("https://example.com/@mira_one_bot")).toBe(false);
    expect(mentioned("@mira_one_bot.example.com")).toBe(false);
    // A name inside code or a link is content, not a mention.
    expect(mentioned("@mira_one_bot hi", [{ type: "code", offset: 0, length: 13 }])).toBe(false);
    expect(isBotMentionedInEntities("@mira_one_bot hi", undefined, 111, undefined)).toBe(false);
  });

  it("computes addressed from entities/caption_entities, complete plain-text usernames and direct replies, and ignores forum_topic_created service replies", async () => {
    const h = createHarness({
      secrets: new Map([
        ["botToken", TOKEN_1],
        ["botToken2", TOKEN_2],
      ]),
      bindings: {
        telegram: {
          channelId: "telegram",
          peerId: GROUP_1,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
        "telegram-2": {
          channelId: "telegram-2",
          peerId: GROUP_2,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(
      () =>
        h.getProvider(TELEGRAM_CHANNEL_ID).status().account === "@mira_one_bot" &&
        h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account === "@mira_two_bot",
    );

    const events1: Array<ChannelInboundEvent & { addressed?: boolean }> = [];
    const events2: Array<ChannelInboundEvent & { addressed?: boolean }> = [];
    h.getProvider(TELEGRAM_CHANNEL_ID).onInbound!((ev) => {
      events1.push(ev as ChannelInboundEvent & { addressed?: boolean });
    });
    h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).onInbound!((ev) => {
      events2.push(ev as ChannelInboundEvent & { addressed?: boolean });
    });

    const from = { id: 99, is_bot: false, first_name: "Member" };
    h.bots[TOKEN_1]!.updates = [
      // 1. Private chat -> addressed: true even without mention or reply.
      {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1700000000,
          text: "私聊消息",
          chat: { id: 42, type: "private" },
          from: { id: 42, is_bot: false, first_name: "Owner" },
        },
      },
      // 2. Case-insensitive mention entity in text -> addressed: true.
      {
        update_id: 2,
        message: {
          message_id: 2,
          date: 1700000000,
          text: "  @MIRA_ONE_BOT 看一下",
          entities: [{ type: "mention", offset: 2, length: 13 }],
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
      // 3. Similar bot username (prefix/superstring) -> NOT a match (no substring matching).
      {
        update_id: 3,
        message: {
          message_id: 3,
          date: 1700000000,
          text: "@mira_one_bot_helper @mira_one @my_mira_one_bot",
          entities: [
            { type: "mention", offset: 0, length: 20 },
            { type: "mention", offset: 21, length: 9 },
            { type: "mention", offset: 31, length: 16 },
          ],
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
      // 4. Plain text containing the complete @username without mention entity -> addressed: true.
      {
        update_id: 4,
        message: {
          message_id: 4,
          date: 1700000000,
          text: "@mira_one_bot without entity",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
      // 5. text_mention entity matching own bot id -> addressed: true.
      {
        update_id: 5,
        message: {
          message_id: 5,
          date: 1700000000,
          text: "Mira One 帮我看下",
          entities: [{ type: "text_mention", offset: 0, length: 8, user: { id: 111 } }],
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
      // 6. Plain group message -> still forwarded, addressed: false.
      {
        update_id: 6,
        message: {
          message_id: 6,
          date: 1700000000,
          text: "普通群聊",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
      // 7. text_mention for the OTHER bot -> addressed: false.
      {
        update_id: 7,
        message: {
          message_id: 7,
          date: 1700000000,
          text: "Mira Two 帮我看下",
          entities: [{ type: "text_mention", offset: 0, length: 8, user: { id: 222 } }],
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
        },
      },
    ];

    h.bots[TOKEN_2]!.updates = [
      // 1. Caption with leading space and caption_entities mentioning @mira_two_bot -> addressed: true.
      {
        update_id: 10,
        message: {
          message_id: 10,
          date: 1700000000,
          caption: "  截图 @Mira_Two_Bot 看看",
          caption_entities: [{ type: "mention", offset: 5, length: 13 }],
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
        },
      },
      // 2. Caption mentioning bot 1 -> addressed: false on bot 2.
      {
        update_id: 11,
        message: {
          message_id: 11,
          date: 1700000000,
          caption: "@mira_one_bot 看看",
          caption_entities: [{ type: "mention", offset: 0, length: 13 }],
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
        },
      },
      // 3. Forum topic service reply from another user -> neither quoted nor addressed.
      {
        update_id: 12,
        message: {
          message_id: 12,
          date: 1700000000,
          text: "话题里的普通消息",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 50,
          reply_to_message: {
            message_id: 50,
            from: { id: 888 },
            forum_topic_created: { name: "需求" },
          },
        },
      },
      // 4. Forum topic service reply authored by own bot -> STILL neither quoted nor addressed.
      {
        update_id: 13,
        message: {
          message_id: 13,
          date: 1700000000,
          text: "话题里的普通消息2",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 51,
          reply_to_message: {
            message_id: 51,
            from: { id: 222 },
            forum_topic_created: { name: "秘书" },
          },
        },
      },
      // 5. Forum topic service reply WITH @mira_two_bot mention -> not quoted, addressed: true.
      {
        update_id: 14,
        message: {
          message_id: 14,
          date: 1700000000,
          text: "@mira_two_bot 帮我记下",
          entities: [{ type: "mention", offset: 0, length: 13 }],
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 51,
          reply_to_message: {
            message_id: 51,
            from: { id: 888 },
            forum_topic_created: { name: "需求" },
          },
        },
      },
      // 6. Direct reply to own bot -> not quoted, addressed: true.
      {
        update_id: 15,
        message: {
          message_id: 15,
          date: 1700000000,
          text: "同意",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: { message_id: 9, from: { id: 222 } },
        },
      },
      // 7. Direct reply to bot 1 -> quoted: true, addressed: false.
      {
        update_id: 16,
        message: {
          message_id: 16,
          date: 1700000000,
          text: "照这个做",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: { message_id: 8, from: { id: 111 } },
        },
      },
    ];

    expect(((await h.getCmd("telegram.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);
    expect(((await h.getCmd("telegram-2.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);

    expect(events1).toHaveLength(7);
    expect(events1.map((e) => (e.kind === "text" ? [e.messageId, e.addressed, e.quoted] : null))).toEqual([
      ["1", true, undefined],
      ["2", true, undefined],
      ["3", false, undefined],
      ["4", true, undefined],
      ["5", true, undefined],
      ["6", false, undefined],
      ["7", false, undefined],
    ]);

    expect(events2).toHaveLength(7);
    expect(events2.map((e) => (e.kind === "text" ? [e.messageId, e.addressed, e.quoted] : null))).toEqual([
      ["10", true, undefined],
      ["11", false, undefined],
      ["12", false, undefined],
      ["13", false, undefined],
      ["14", true, undefined],
      ["15", true, undefined],
      ["16", false, true],
    ]);

    await h.kernel.dispose();
  });

  it("populates replyToMessageId, replyToText, and replyToSenderIsSelf independently across both bots", async () => {
    const h = createHarness({
      secrets: new Map([
        ["botToken", TOKEN_1],
        ["botToken2", TOKEN_2],
      ]),
      bindings: {
        telegram: {
          channelId: "telegram",
          peerId: GROUP_1,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
        "telegram-2": {
          channelId: "telegram-2",
          peerId: GROUP_2,
          chatType: "group",
          ownerSenderKeys: ["user:42"],
          activeTarget: { kind: "secretary" },
          boundAt: 1700000000000,
        },
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(
      () =>
        h.getProvider(TELEGRAM_CHANNEL_ID).status().account === "@mira_one_bot" &&
        h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account === "@mira_two_bot",
    );

    type InboundWithReply = Extract<ChannelInboundEvent, { kind: "text" }> & {
      addressed?: boolean;
      replyToMessageId?: string;
      replyToText?: string;
      replyToSenderIsSelf?: boolean;
    };
    const events1: InboundWithReply[] = [];
    const events2: InboundWithReply[] = [];
    h.getProvider(TELEGRAM_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events1.push(ev as InboundWithReply);
    });
    h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events2.push(ev as InboundWithReply);
    });

    const from = { id: 99, is_bot: false, first_name: "Member" };
    const longText = "a".repeat(1200);
    const longCaption = "说".repeat(1100);
    const emojiBoundaryQuote = `${"x".repeat(999)}😀TRAILING`;
    const expectedEmojiQuote = `${"x".repeat(999)}😀`;

    h.bots[TOKEN_1]!.updates = [
      // 1. Reply to bot 1's own text message -> replyToSenderIsSelf: true, quoted omitted, addressed: true.
      {
        update_id: 1,
        message: {
          message_id: 101,
          date: 1700000000,
          text: "好的收到",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 50,
            from: { id: 111, is_bot: true },
            text: "  任务已派发  ",
          },
        },
      },
      // 2. Reply to another person while mentioning @mira_one_bot -> quoted: true, forwarded omitted, replyToSenderIsSelf omitted.
      {
        update_id: 2,
        message: {
          message_id: 102,
          date: 1700000000,
          text: "@mira_one_bot 请跟进这条",
          entities: [{ type: "mention", offset: 0, length: 13 }],
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 51,
            from: { id: 777, is_bot: false },
            text: "线上报错 502",
          },
        },
      },
      // 3. Partial quote of another user's message -> replyToText uses quote.text, not full message text.
      {
        update_id: 3,
        message: {
          message_id: 103,
          date: 1700000000,
          text: "修这一段",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 52,
            from: { id: 777, is_bot: false },
            text: "前面一大段背景说明，然后是核心报错：timeout after 30s，以及结尾。",
          },
          quote: { text: "  核心报错：timeout after 30s  ", position: 12, is_manual: true },
        },
      },
      // 4. Empty quote (e.g. rich message) falls back to reply_to_message.text.
      {
        update_id: 4,
        message: {
          message_id: 104,
          date: 1700000000,
          text: "看完整原文",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 53,
            from: { id: 777, is_bot: false },
            text: "完整原文回退",
          },
          quote: { text: "   ", position: 0 },
        },
      },
      // 5. Pure forward (no reply, no quote) -> forwarded: true, quoted omitted, replyTo* omitted.
      {
        update_id: 5,
        message: {
          message_id: 105,
          date: 1700000000,
          text: "转发来的通知内容",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          forward_origin: { type: "user", date: 1699999990, sender_user: { id: 888, is_bot: false, first_name: "Alice" } },
        },
      },
      // 6. Forum topic root message (even if authored by bot 1) -> NOT a reply.
      {
        update_id: 6,
        message: {
          message_id: 106,
          date: 1700000000,
          text: "话题里的普通消息",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 60,
          reply_to_message: {
            message_id: 60,
            from: { id: 111, is_bot: true },
            text: "不应被提取的根消息文字",
            forum_topic_created: { name: "需求" },
          },
        },
      },
      // 7. Over-long text (>1000 chars) -> truncated to exactly 1000 chars.
      {
        update_id: 7,
        message: {
          message_id: 107,
          date: 1700000000,
          text: "看这段长文",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 61,
            from: { id: 777, is_bot: false },
            text: longText,
          },
        },
      },
      // 8. Over-long emoji-boundary quote -> truncated to 1000 Unicode code points without splitting surrogate pair.
      {
        update_id: 8,
        message: {
          message_id: 108,
          date: 1700000000,
          text: "截断边界测试",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 62,
            from: { id: 777, is_bot: false },
            text: "original",
          },
          quote: { text: emojiBoundaryQuote, position: 0 },
        },
      },
      // 9. Reply to bot 2 seen by bot 1 -> NOT self for bot 1.
      {
        update_id: 9,
        message: {
          message_id: 109,
          date: 1700000000,
          text: "回给机器人2",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 63,
            from: { id: 222, is_bot: true },
            text: "bot 2 消息",
          },
        },
      },
      // 10. Reply to own bot's bare photo without caption -> replyToMessageId & replyToSenderIsSelf set, replyToText omitted.
      {
        update_id: 10,
        message: {
          message_id: 110,
          date: 1700000000,
          text: "这张图不错",
          chat: { id: Number(GROUP_1), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 64,
            from: { id: 111, is_bot: true },
            photo: [{ file_id: "photo_1", file_unique_id: "u1", width: 100, height: 100 }],
          },
        },
      },
    ];

    h.bots[TOKEN_2]!.updates = [
      // 1. Reply to bot 2's own photo caption -> replyToSenderIsSelf: true, replyToText uses caption (truncated to 1000).
      {
        update_id: 21,
        message: {
          message_id: 201,
          date: 1700000000,
          text: "这张说明收到",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 70,
            from: { id: 222, is_bot: true },
            caption: longCaption,
          },
        },
      },
      // 2. Reply to bot 1 seen by bot 2 -> NOT self for bot 2, quoted: true.
      {
        update_id: 22,
        message: {
          message_id: 202,
          date: 1700000000,
          text: "@mira_two_bot 看机器人1说的",
          entities: [{ type: "mention", offset: 0, length: 13 }],
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 71,
            from: { id: 111, is_bot: true },
            text: "bot 1 消息",
          },
        },
      },
      // 3. Partial quote of bot 2's own message seen by bot 2 -> replyToSenderIsSelf: true, quoted: true, replyToText = snippet.
      {
        update_id: 23,
        message: {
          message_id: 203,
          date: 1700000000,
          text: "展开说说这句",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 72,
            from: { id: 222, is_bot: true },
            text: "完整回复内容 ABC",
          },
          quote: { text: "内容 ABC", position: 5 },
        },
      },
      // 4. External reply with quote inside a forum topic (with forum_topic_created service message) -> quote extracted, no local replyToMessageId/self.
      {
        update_id: 24,
        message: {
          message_id: 204,
          date: 1700000000,
          text: "跨群引用看看",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 80,
          reply_to_message: {
            message_id: 80,
            from: { id: 222, is_bot: true },
            forum_topic_created: { name: "外部引用" },
          },
          external_reply: {
            origin: { type: "user", date: 1699999990, sender_user: { id: 888, is_bot: false, first_name: "Bob" } },
            chat: { id: -100999, type: "supergroup" },
            message_id: 999,
          },
          quote: { text: "外部片段引用", position: 0 },
        },
      },
      // 5. Reply to another person in private chat with caption -> replyToText uses caption, replyToSenderIsSelf omitted.
      {
        update_id: 25,
        message: {
          message_id: 205,
          date: 1700000000,
          text: "这个图里是什么",
          chat: { id: 42, type: "private" },
          from: { id: 42, is_bot: false, first_name: "Owner" },
          reply_to_message: {
            message_id: 73,
            from: { id: 42, is_bot: false },
            caption: "  报错截图说明  ",
          },
        },
      },
      // 6. Forum topic root message on bot 2 -> NOT a reply.
      {
        update_id: 26,
        message: {
          message_id: 206,
          date: 1700000000,
          text: "普通话题消息",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          is_topic_message: true,
          message_thread_id: 81,
          reply_to_message: {
            message_id: 81,
            from: { id: 222, is_bot: true },
            forum_topic_created: { name: "秘书" },
          },
        },
      },
      // 7. Pure forward on bot 2 -> forwarded: true, quoted omitted, replyTo* omitted.
      {
        update_id: 27,
        message: {
          message_id: 207,
          date: 1700000000,
          text: "纯转发消息",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          forward_origin: { type: "hidden_user", date: 1699999990, sender_user_name: "X" },
        },
      },
      // 8. Incoming caption message replying to bot 2's message.
      {
        update_id: 28,
        message: {
          message_id: 208,
          date: 1700000000,
          caption: "补充一张截图",
          chat: { id: Number(GROUP_2), type: "supergroup" },
          from,
          reply_to_message: {
            message_id: 74,
            from: { id: 222, is_bot: true },
            text: "请提供截图",
          },
        },
      },
    ];

    expect(((await h.getCmd("telegram.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);
    expect(((await h.getCmd("telegram-2.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);

    expect(events1).toHaveLength(10);
    // 1. Reply to bot 1
    expect(events1[0]).toMatchObject({
      messageId: "101",
      addressed: true,
      replyToMessageId: "50",
      replyToText: "任务已派发",
      replyToSenderIsSelf: true,
    });
    expect(events1[0]).not.toHaveProperty("quoted");
    expect(events1[0]).not.toHaveProperty("forwarded");
    // 2. Reply to another user + @mira_one_bot
    expect(events1[1]).toMatchObject({
      messageId: "102",
      addressed: true,
      quoted: true,
      replyToMessageId: "51",
      replyToText: "线上报错 502",
    });
    expect(events1[1]).not.toHaveProperty("forwarded");
    expect(events1[1]).not.toHaveProperty("replyToSenderIsSelf");
    // 3. Partial quote
    expect(events1[2]).toMatchObject({
      messageId: "103",
      addressed: false,
      quoted: true,
      replyToMessageId: "52",
      replyToText: "核心报错：timeout after 30s",
    });
    expect(events1[2]).not.toHaveProperty("replyToSenderIsSelf");
    // 4. Blank quote falls back to reply_to_message.text
    expect(events1[3]).toMatchObject({
      messageId: "104",
      quoted: true,
      replyToMessageId: "53",
      replyToText: "完整原文回退",
    });
    // 5. Pure forward
    expect(events1[4]).toMatchObject({
      messageId: "105",
      addressed: false,
      forwarded: true,
    });
    expect(events1[4]).not.toHaveProperty("quoted");
    expect(events1[4]).not.toHaveProperty("replyToMessageId");
    expect(events1[4]).not.toHaveProperty("replyToText");
    expect(events1[4]).not.toHaveProperty("replyToSenderIsSelf");
    // 6. Forum topic root message
    expect(events1[5]).toMatchObject({
      messageId: "106",
      addressed: false,
    });
    expect(events1[5]).not.toHaveProperty("quoted");
    expect(events1[5]).not.toHaveProperty("replyToMessageId");
    expect(events1[5]).not.toHaveProperty("replyToText");
    expect(events1[5]).not.toHaveProperty("replyToSenderIsSelf");
    // 7. Over-long reply_to_message.text truncation
    expect(events1[6]!.replyToText).toBe("a".repeat(1000));
    expect(events1[6]!.replyToMessageId).toBe("61");
    // 8. Emoji surrogate-pair safe truncation (1000 code points)
    expect(events1[7]!.replyToText).toBe(expectedEmojiQuote);
    expect(Array.from(events1[7]!.replyToText!)).toHaveLength(1000);
    // 9. Reply to bot 2 seen by bot 1
    expect(events1[8]).toMatchObject({
      messageId: "109",
      addressed: false,
      quoted: true,
      replyToMessageId: "63",
      replyToText: "bot 2 消息",
    });
    expect(events1[8]).not.toHaveProperty("replyToSenderIsSelf");
    // 10. Reply to bare photo without caption
    expect(events1[9]).toMatchObject({
      messageId: "110",
      addressed: true,
      replyToMessageId: "64",
      replyToSenderIsSelf: true,
    });
    expect(events1[9]).not.toHaveProperty("replyToText");
    expect(events1[9]).not.toHaveProperty("quoted");

    expect(events2).toHaveLength(8);
    // 1. Reply to bot 2's own caption (truncated)
    expect(events2[0]).toMatchObject({
      messageId: "201",
      addressed: true,
      replyToMessageId: "70",
      replyToText: "说".repeat(1000),
      replyToSenderIsSelf: true,
    });
    expect(events2[0]).not.toHaveProperty("quoted");
    // 2. Reply to bot 1 seen by bot 2 + @mira_two_bot
    expect(events2[1]).toMatchObject({
      messageId: "202",
      addressed: true,
      quoted: true,
      replyToMessageId: "71",
      replyToText: "bot 1 消息",
    });
    expect(events2[1]).not.toHaveProperty("forwarded");
    expect(events2[1]).not.toHaveProperty("replyToSenderIsSelf");
    // 3. Partial quote of bot 2 seen by bot 2
    expect(events2[2]).toMatchObject({
      messageId: "203",
      addressed: true,
      quoted: true,
      replyToMessageId: "72",
      replyToText: "内容 ABC",
      replyToSenderIsSelf: true,
    });
    // 4. External reply inside forum topic with quote
    expect(events2[3]).toMatchObject({
      messageId: "204",
      addressed: false,
      quoted: true,
      replyToText: "外部片段引用",
    });
    expect(events2[3]).not.toHaveProperty("replyToMessageId");
    expect(events2[3]).not.toHaveProperty("replyToSenderIsSelf");
    // 5. Private chat reply to caption
    expect(events2[4]).toMatchObject({
      messageId: "205",
      addressed: true,
      quoted: true,
      replyToMessageId: "73",
      replyToText: "报错截图说明",
    });
    expect(events2[4]).not.toHaveProperty("replyToSenderIsSelf");
    // 6. Forum topic root message on bot 2
    expect(events2[5]).toMatchObject({
      messageId: "206",
      addressed: false,
    });
    expect(events2[5]).not.toHaveProperty("quoted");
    expect(events2[5]).not.toHaveProperty("replyToMessageId");
    expect(events2[5]).not.toHaveProperty("replyToText");
    expect(events2[5]).not.toHaveProperty("replyToSenderIsSelf");
    // 7. Pure forward on bot 2
    expect(events2[6]).toMatchObject({
      messageId: "207",
      addressed: false,
      forwarded: true,
    });
    expect(events2[6]).not.toHaveProperty("quoted");
    expect(events2[6]).not.toHaveProperty("replyToMessageId");
    expect(events2[6]).not.toHaveProperty("replyToText");
    expect(events2[6]).not.toHaveProperty("replyToSenderIsSelf");
    // 8. Incoming caption replying to bot 2
    expect(events2[7]).toMatchObject({
      messageId: "208",
      addressed: true,
      replyToMessageId: "74",
      replyToText: "请提供截图",
      replyToSenderIsSelf: true,
    });
    expect(events2[7]).not.toHaveProperty("quoted");

    await h.kernel.dispose();
  });
});
