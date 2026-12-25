import { createKernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelInboundEvent,
  type ChannelProvider,
  type PluginPageContribution,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { FORUM_TOPICS_STORAGE_KEY, TOPICS_NO_RIGHTS_HINT } from "../src/forum-topics.ts";
import { createTelegramPlugin, TELEGRAM_CHANNEL_ID, TELEGRAM_PAGE_ID } from "../src/index.ts";

const GROUP = "-1001234";
const OWNER = 42;

interface FakeTelegram {
  isForum: boolean;
  canManageTopics: boolean;
  /** Thread ids Telegram treats as deleted. */
  deletedThreads: Set<number>;
  updates: unknown[];
}

interface Call {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

function json(result: unknown, status = 200): Response {
  return new Response(JSON.stringify(status === 200 ? { ok: true, result } : result), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function setup(options: {
  peerId?: string;
  isForum?: boolean;
  canManageTopics?: boolean;
  storage?: Map<string, unknown>;
}) {
  const fake: FakeTelegram = {
    isForum: options.isForum ?? true,
    canManageTopics: options.canManageTopics ?? true,
    deletedThreads: new Set(),
    updates: [],
  };
  const calls: Call[] = [];
  let nextThread = 100;
  let nextMessage = 1;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    calls.push({ method, body });
    switch (method) {
      case "getMe":
        return json({ id: 1, is_bot: true, first_name: "Mira", username: "mira_test_bot" });
      case "getChat":
        return json({
          id: Number(body.chat_id),
          type: Number(body.chat_id) < 0 ? "supergroup" : "private",
          ...(fake.isForum ? { is_forum: true } : {}),
        });
      case "createForumTopic":
        if (!fake.canManageTopics) {
          return json(
            { ok: false, error_code: 400, description: "Bad Request: not enough rights to create a topic" },
            400,
          );
        }
        return json({ message_thread_id: nextThread++, name: body.name, icon_color: 7322096 });
      case "getForumTopicIconStickers":
        return json([
          { emoji: "❗️", custom_emoji_id: "icon-decision" },
          { emoji: "🗣", custom_emoji_id: "icon-secretary" },
          { emoji: "📰", custom_emoji_id: "icon-activity" },
        ]);
      case "editForumTopic": {
        const thread = Number(body.message_thread_id);
        if (fake.deletedThreads.has(thread)) {
          return json({ ok: false, error_code: 400, description: "Bad Request: TOPIC_ID_INVALID" }, 400);
        }
        return json(true);
      }
      case "sendMessage": {
        const thread = body.message_thread_id;
        if (typeof thread === "number" && fake.deletedThreads.has(thread)) {
          return json(
            { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
            400,
          );
        }
        return json({
          message_id: nextMessage++,
          date: 1700000000,
          chat: { id: Number(body.chat_id), type: "supergroup" },
          text: String(body.text ?? ""),
        });
      }
      case "getUpdates": {
        const result = fake.updates;
        fake.updates = [];
        return json(result);
      }
      default:
        return json(true);
    }
  }) as typeof fetch;

  const storage = options.storage ?? new Map<string, unknown>();
  const kernel = createKernel({
    pluginsConfig: { preset: "all", plugins: [{ id: "telegram", enabled: true, config: {} }] },
  });
  kernel.services.register("store", {
    kv: {
      async get(k: string) {
        if (k !== "remote_control:bindings_v1") return undefined;
        return {
          telegram: {
            channelId: "telegram",
            peerId: options.peerId ?? GROUP,
            ownerSenderKeys: [`user:${OWNER}`],
            activeTarget: { kind: "secretary" },
            boundAt: 1700000000000,
          },
        };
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
            storage.set(k, structuredClone(v));
          },
        },
        secrets: {
          async get(k: string) {
            return k === "botToken" ? "123:test_token" : undefined;
          },
          async set() {},
          async delete() {},
        },
      };
    },
  });
  kernel.register(createTelegramPlugin({ fetchImpl, autoPoll: false }));
  await kernel.reconcile();
  const provider = kernel.contributions
    .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
    .find((p) => p.id === TELEGRAM_CHANNEL_ID)!;
  const page = kernel.contributions
    .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
    .find((p) => p.id === TELEGRAM_PAGE_ID)!;
  const created = () => calls.filter((c) => c.method === "createForumTopic");
  const sent = () => calls.filter((c) => c.method === "sendMessage");
  return { kernel, provider, page, fake, calls, storage, created, sent };
}

describe("telegram forum topic lanes", () => {
  it("creates the three lane topics once, persists them and routes each lane to its topic", async () => {
    const t = await setup({});
    const view = await t.provider.syncTopics!(GROUP);
    expect(view.mode).toBe("topics");
    expect(view.lanes).toEqual([
      { lane: "decision", name: "待决策", threadId: "100" },
      { lane: "secretary", name: "秘书", threadId: "101" },
      { lane: "activity", name: "动态", threadId: "102" },
    ]);
    expect(t.created().map((c) => c.body.name)).toEqual(["待决策", "秘书", "动态"]);
    expect(t.created().map((c) => c.body.icon_custom_emoji_id)).toEqual([
      "icon-decision",
      "icon-secretary",
      "icon-activity",
    ]);
    expect(t.storage.get(FORUM_TOPICS_STORAGE_KEY)).toEqual({
      [GROUP]: { decision: 100, secretary: 101, activity: 102 },
    });

    await t.provider.sendCard!(GROUP, { id: "c1", title: "审批", body: "b", actions: [] }, { lane: "decision" });
    await t.provider.send({ target: GROUP, text: "通知", lane: "activity" });
    await t.provider.send({ target: GROUP, text: "秘书回复" });
    expect(t.sent().map((c) => c.body.message_thread_id)).toEqual([100, 102, 101]);

    // A later sync reuses the stored topics instead of creating new ones.
    await t.provider.syncTopics!(GROUP);
    expect(t.created()).toHaveLength(3);
    await t.kernel.dispose();
  });

  it("reuses the persisted mapping after restart without creating topics", async () => {
    const storage = new Map<string, unknown>([
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP]: { decision: 7, secretary: 8, activity: 9 } }],
    ]);
    const t = await setup({ storage });
    await t.provider.sendCard!(GROUP, { id: "c1", title: "t", body: "b", actions: [] }, { lane: "decision" });
    expect(t.created()).toHaveLength(0);
    expect(t.sent()[0]?.body.message_thread_id).toBe(7);
    expect((await t.provider.topics!(GROUP)).mode).toBe("topics");
    await t.kernel.dispose();
  });

  it("recreates a deleted topic once and retries the send in the new topic", async () => {
    const storage = new Map<string, unknown>([
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP]: { decision: 7, secretary: 8, activity: 9 } }],
    ]);
    const t = await setup({ storage });
    // Settle the startup sync first, then delete the topic so the send path must recover.
    await t.provider.syncTopics!(GROUP);
    t.fake.deletedThreads.add(9);
    const res = await t.provider.send({ target: GROUP, text: "失败通知", lane: "activity" });
    expect(res.ok).toBe(true);
    expect(t.created().map((c) => c.body.name)).toEqual(["动态"]);
    expect(t.sent().map((c) => c.body.message_thread_id)).toEqual([9, 100]);
    expect(t.storage.get(FORUM_TOPICS_STORAGE_KEY)).toEqual({
      [GROUP]: { decision: 7, secretary: 8, activity: 100 },
    });
    await t.kernel.dispose();
  });

  it("sync restores lane icons on existing topics and recreates a deleted one with its icon", async () => {
    const storage = new Map<string, unknown>([
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP]: { decision: 7, secretary: 8, activity: 9 } }],
    ]);
    const t = await setup({ storage });
    t.fake.deletedThreads.add(8);
    const view = await t.provider.syncTopics!(GROUP);
    const edits = t.calls.filter((c) => c.method === "editForumTopic");
    expect(edits.map((c) => [c.body.message_thread_id, c.body.icon_custom_emoji_id])).toEqual([
      [7, "icon-decision"],
      [8, "icon-secretary"],
      [9, "icon-activity"],
    ]);
    expect(t.created().map((c) => [c.body.name, c.body.icon_custom_emoji_id])).toEqual([
      ["秘书", "icon-secretary"],
    ]);
    expect(view.lanes.find((l) => l.lane === "secretary")?.threadId).toBe("100");
    await t.kernel.dispose();
  });

  it("clearChat deletes every lane topic and recreates empty ones", async () => {
    const storage = new Map<string, unknown>([
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP]: { decision: 7, secretary: 8, activity: 9 } }],
    ]);
    const t = await setup({ storage });
    expect(await t.provider.clearChat!(GROUP)).toEqual({ ok: true });
    const deleted = t.calls.filter((c) => c.method === "deleteForumTopic");
    expect(deleted.map((c) => c.body.message_thread_id)).toEqual([7, 8, 9]);
    expect(t.created().map((c) => c.body.name)).toEqual(["待决策", "秘书", "动态"]);
    expect(storage.get(FORUM_TOPICS_STORAGE_KEY)).toEqual({
      [GROUP]: { decision: 100, secretary: 101, activity: 102 },
    });
    await t.kernel.dispose();
  });

  it("keeps private chats and non-forum groups in one conversation without thread ids", async () => {
    const priv = await setup({ peerId: "88888" });
    await priv.provider.sendCard!("88888", { id: "c", title: "t", body: "b", actions: [] }, { lane: "decision" });
    expect(priv.calls.some((c) => c.method === "getChat" || c.method === "createForumTopic")).toBe(false);
    expect(priv.sent()[0]?.body).not.toHaveProperty("message_thread_id");
    expect(await priv.provider.syncTopics!("88888")).toMatchObject({ mode: "single" });
    await priv.kernel.dispose();

    const group = await setup({ isForum: false });
    await group.provider.send({ target: GROUP, text: "x", lane: "activity" });
    expect(group.created()).toHaveLength(0);
    expect(group.sent()[0]?.body).not.toHaveProperty("message_thread_id");
    const view = await group.provider.syncTopics!(GROUP);
    expect(view.mode).toBe("single");
    expect(view.hint).toBeUndefined();
    await group.kernel.dispose();
  });

  it("falls back to the main conversation with a hint when the bot cannot manage topics", async () => {
    const t = await setup({ canManageTopics: false });
    const view = await t.provider.syncTopics!(GROUP);
    expect(view).toMatchObject({ mode: "single", hint: TOPICS_NO_RIGHTS_HINT });
    expect(view.lanes.every((l) => l.threadId === undefined)).toBe(true);
    const res = await t.provider.send({ target: GROUP, text: "x", lane: "decision" });
    expect(res.ok).toBe(true);
    expect(t.sent()[0]?.body).not.toHaveProperty("message_thread_id");

    // Once the admin grants the right, a sync creates the topics and clears the hint.
    t.fake.canManageTopics = true;
    const fixed = await t.provider.syncTopics!(GROUP);
    expect(fixed.mode).toBe("topics");
    expect(fixed.hint).toBeUndefined();
    await t.kernel.dispose();
  });

  it("tags inbound text with the lane of its topic; General stays untagged", async () => {
    const storage = new Map<string, unknown>([
      [FORUM_TOPICS_STORAGE_KEY, { [GROUP]: { decision: 7, secretary: 8, activity: 9 } }],
    ]);
    const t = await setup({ storage });
    const events: ChannelInboundEvent[] = [];
    t.provider.onInbound!((ev) => {
      events.push(ev);
    });
    const chat = { id: Number(GROUP), type: "supergroup", is_forum: true };
    const from = { id: OWNER, is_bot: false, first_name: "Owner" };
    t.fake.updates = [
      { update_id: 1, message: { message_id: 11, date: 1, text: "在待决策", chat, from, message_thread_id: 7, is_topic_message: true } },
      { update_id: 2, message: { message_id: 12, date: 1, text: "在秘书", chat, from, message_thread_id: 8, is_topic_message: true } },
      { update_id: 3, message: { message_id: 13, date: 1, text: "在主话题", chat, from } },
      { update_id: 4, message: { message_id: 14, date: 1, text: "别的话题", chat, from, message_thread_id: 55, is_topic_message: true } },
    ];
    expect((await t.page.onAction!("poll-now", {}, {})).ok).toBe(true);
    const lanes = events.map((e) => (e.kind === "text" ? [e.text, e.lane] : null));
    expect(lanes).toEqual([
      ["在待决策", "decision"],
      ["在秘书", "secretary"],
      ["在主话题", undefined],
      ["别的话题", undefined],
    ]);
    await t.kernel.dispose();
  });
});
