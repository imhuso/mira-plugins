import en from "../locales/en.json";
import {
  CHANNEL_LANES,
  type ChannelLane,
  type ChannelTopicsView,
} from "@mira/ui-api";

export type TranslateFn = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const defaultTranslate: TranslateFn = (key) =>
  (en.messages as Readonly<Record<string, string>>)[key] ?? key;

/** Plugin storage key: `{ [chatId]: { [lane]: message_thread_id } }`. */
export const FORUM_TOPICS_STORAGE_KEY = "forum_topics_v1";

/** Forum topic created for each lane. */
export const LANE_TOPIC_NAMES: Readonly<Record<ChannelLane, string>> = {
  decision: "待决策",
  secretary: "秘书",
  activity: "动态",
};

/**
 * Topic icon per lane: an emoji from Telegram's fixed topic-icon set (`getForumTopicIconStickers`),
 * with a topic color as fallback when the icon set cannot be fetched.
 */
export const LANE_TOPIC_ICONS: Readonly<Record<ChannelLane, { readonly emoji: string; readonly color: number }>> = {
  decision: { emoji: "❗", color: 0xfb6f5f },
  secretary: { emoji: "🗣", color: 0x6fb9f0 },
  activity: { emoji: "📰", color: 0x8eee98 },
};

export const TOPICS_NO_RIGHTS_HINT: string = en.messages["topics.noRightsHint"];

/** Bot API errors meaning the stored topic no longer exists and may be recreated. */
const THREAD_MISSING_PATTERN = /message thread not found|thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i;
/** `editForumTopic` with an unchanged icon: the topic exists and already looks right. */
const TOPIC_NOT_MODIFIED_PATTERN = /TOPIC_NOT_MODIFIED|not modified/i;

export function isThreadMissingError(detail: string): boolean {
  return THREAD_MISSING_PATTERN.test(detail);
}

function errorText(err: unknown): string {
  if (err && typeof err === "object" && "description" in err) return String(err.description);
  return err instanceof Error ? err.message : String(err);
}

type LaneThreads = Partial<Record<ChannelLane, number>>;
type TopicStore = Record<string, LaneThreads>;

export interface ForumTopicApi {
  getChat(chatId: string): Promise<{ readonly is_forum?: boolean }>;
  getForumTopicIconStickers(): Promise<
    readonly { readonly emoji?: string; readonly custom_emoji_id?: string }[]
  >;
  createForumTopic(
    chatId: string,
    name: string,
    other?: { icon_color?: number; icon_custom_emoji_id?: string },
  ): Promise<{ readonly message_thread_id: number }>;
  editForumTopic(
    chatId: string,
    messageThreadId: number,
    other?: { icon_custom_emoji_id?: string },
  ): Promise<unknown>;
  deleteForumTopic(chatId: string, messageThreadId: number): Promise<unknown>;
}

export interface ForumTopicStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
}

/**
 * Maps Core lanes to forum topics of the bound Telegram chat. Private chats and non-forum groups
 * stay in single-conversation mode: every lane resolves to no thread id.
 */
export class ForumTopicRouter {
  private store: TopicStore | undefined;
  /** Chats checked with `getChat` this process: `true` = forum supergroup. */
  private readonly forumChats = new Map<string, boolean>();
  private readonly ensuring = new Map<string, Promise<void>>();
  private noRights = false;
  /** Lane → `custom_emoji_id` of its topic icon; fetched once per process. */
  private iconIds: Promise<Partial<Record<ChannelLane, string>>> | undefined;

  constructor(
    private readonly storage: ForumTopicStorage,
    private readonly onHintChange: (hint: string | undefined) => void,
    private readonly storageKey: string = FORUM_TOPICS_STORAGE_KEY,
    private readonly t: TranslateFn = defaultTranslate,
  ) {}

  /** Stored thread for `lane`; never creates topics on its own. `undefined` = main conversation. */
  async threadFor(_api: ForumTopicApi, chatId: string, lane: ChannelLane): Promise<number | undefined> {
    return (await this.load())[chatId]?.[lane];
  }

  /** Drops a topic Telegram reported missing and creates it again (once per call). */
  async recreate(api: ForumTopicApi, chatId: string, lane: ChannelLane): Promise<number | undefined> {
    const store = await this.load();
    const lanes = store[chatId];
    if (lanes?.[lane] === undefined) return undefined;
    delete lanes[lane];
    await this.storage.set(this.storageKey, store);
    await this.createMissing(api, chatId);
    return store[chatId]?.[lane];
  }

  /** Lane of an inbound message posted in `threadId`; General and unknown topics have none. */
  async laneOf(chatId: string, threadId: number): Promise<ChannelLane | undefined> {
    const lanes = (await this.load())[chatId];
    if (!lanes) return undefined;
    return CHANNEL_LANES.find((lane) => lanes[lane] === threadId);
  }

  async view(chatId: string): Promise<ChannelTopicsView> {
    const lanes = (await this.load())[chatId] ?? {};
    const mapped = CHANNEL_LANES.some((lane) => lanes[lane] !== undefined);
    const hint = this.noRights ? this.t("topics.noRightsHint") : undefined;
    return {
      mode: mapped ? "topics" : "single",
      lanes: CHANNEL_LANES.map((lane) => ({
        lane,
        name: LANE_TOPIC_NAMES[lane],
        ...(lanes[lane] !== undefined ? { threadId: String(lanes[lane]) } : {}),
      })),
      ...(hint ? { hint } : {}),
    };
  }

  /** Re-checks the chat type, creates missing topics and restores lane icons on existing ones. */
  async sync(api: ForumTopicApi, chatId: string): Promise<ChannelTopicsView> {
    await this.ensure(api, chatId, true);
    return this.view(chatId);
  }

  /**
   * `/clear` for forum chats: deletes every existing lane topic with all its messages (no 48h
   * limit) and creates fresh empty ones. Chats with no mapped topics are left untouched so
   * `/clear` never creates topics before Core asks via `syncTopics`.
   */
  async reset(api: ForumTopicApi, chatId: string): Promise<void> {
    const store = await this.load();
    const lanes = store[chatId];
    if (!lanes || !CHANNEL_LANES.some((lane) => lanes[lane] !== undefined)) return;
    await this.ensure(api, chatId, false);
    if (this.forumChats.get(chatId) !== true) return;
    for (const lane of CHANNEL_LANES) {
      const threadId = lanes[lane];
      if (threadId === undefined) continue;
      try {
        await api.deleteForumTopic(chatId, threadId);
      } catch (err) {
        // Without rights the topic stays; keep its mapping so messages still land there.
        if (!isThreadMissingError(errorText(err))) continue;
      }
      delete lanes[lane];
    }
    await this.storage.set(this.storageKey, store);
    await this.createMissing(api, chatId);
  }

  private async ensure(api: ForumTopicApi, chatId: string, force: boolean): Promise<void> {
    // Private chats have positive ids; only groups can be forums.
    if (!chatId.startsWith("-")) return;
    const pending = this.ensuring.get(chatId);
    if (pending) return pending;
    if (!force && this.forumChats.has(chatId)) return;
    const run = this.check(api, chatId, force).finally(() => this.ensuring.delete(chatId));
    this.ensuring.set(chatId, run);
    return run;
  }

  private async check(api: ForumTopicApi, chatId: string, force: boolean): Promise<void> {
    let chat: { readonly is_forum?: boolean };
    try {
      chat = await api.getChat(chatId);
    } catch {
      // Network / API hiccup: keep the current mapping and retry on the next send.
      return;
    }
    const isForum = chat.is_forum === true;
    this.forumChats.set(chatId, isForum);
    if (!isForum) {
      // Topics were turned off: forget old thread ids so sends go to the single conversation.
      const store = await this.load();
      if (store[chatId]) {
        delete store[chatId];
        await this.storage.set(this.storageKey, store);
      }
      this.setNoRights(false);
      return;
    }
    await this.createMissing(api, chatId);
    if (force) await this.restoreIcons(api, chatId);
  }

  private async resolveIconIds(api: ForumTopicApi): Promise<Partial<Record<ChannelLane, string>>> {
    this.iconIds ??= api.getForumTopicIconStickers().then(
      (stickers) => {
        const ids: Partial<Record<ChannelLane, string>> = {};
        if (!Array.isArray(stickers)) return ids;
        for (const lane of CHANNEL_LANES) {
          // Telegram may append U+FE0F to the emoji; compare without it.
          const want = LANE_TOPIC_ICONS[lane].emoji.replace(/\uFE0F/g, "");
          const hit = stickers.find((s) => s?.emoji?.replace(/\uFE0F/g, "") === want);
          if (typeof hit?.custom_emoji_id === "string") ids[lane] = hit.custom_emoji_id;
        }
        return ids;
      },
      () => {
        // Retry on the next sync; this round falls back to topic colors.
        this.iconIds = undefined;
        return {};
      },
    );
    return this.iconIds;
  }

  private async createMissing(api: ForumTopicApi, chatId: string): Promise<void> {
    const store = await this.load();
    const lanes = (store[chatId] ??= {});
    if (CHANNEL_LANES.every((lane) => lanes[lane] !== undefined)) {
      this.setNoRights(false);
      return;
    }
    const iconIds = await this.resolveIconIds(api);
    let failed = false;
    let created = false;
    for (const lane of CHANNEL_LANES) {
      if (lanes[lane] !== undefined) continue;
      const iconId = iconIds[lane];
      try {
        const topic = await api.createForumTopic(
          chatId,
          LANE_TOPIC_NAMES[lane],
          iconId ? { icon_custom_emoji_id: iconId } : { icon_color: LANE_TOPIC_ICONS[lane].color },
        );
        lanes[lane] = topic.message_thread_id;
        created = true;
      } catch {
        failed = true;
        break;
      }
    }
    if (created) await this.storage.set(this.storageKey, store);
    this.setNoRights(failed);
  }

  /**
   * Sets each lane's icon on topics that already exist (topics made before icons, or edited by
   * hand). A topic deleted in Telegram is dropped and recreated with its icon.
   */
  private async restoreIcons(api: ForumTopicApi, chatId: string): Promise<void> {
    const lanes = (await this.load())[chatId];
    if (!lanes) return;
    const iconIds = await this.resolveIconIds(api);
    let missing = false;
    for (const lane of CHANNEL_LANES) {
      const threadId = lanes[lane];
      const iconId = iconIds[lane];
      if (threadId === undefined || !iconId) continue;
      try {
        await api.editForumTopic(chatId, threadId, { icon_custom_emoji_id: iconId });
      } catch (err) {
        const detail = errorText(err);
        if (TOPIC_NOT_MODIFIED_PATTERN.test(detail)) continue;
        if (isThreadMissingError(detail)) {
          delete lanes[lane];
          missing = true;
        }
        // Other failures (rights, rate limit) leave the topic as is.
      }
    }
    if (!missing) return;
    await this.storage.set(this.storageKey, await this.load());
    await this.createMissing(api, chatId);
  }

  private setNoRights(next: boolean): void {
    if (this.noRights === next) return;
    this.noRights = next;
    this.onHintChange(next ? this.t("topics.noRightsHint") : undefined);
  }

  private async load(): Promise<TopicStore> {
    if (!this.store) {
      const raw = await this.storage.get<unknown>(this.storageKey);
      this.store = parseTopicStore(raw);
    }
    return this.store;
  }
}

function parseTopicStore(raw: unknown): TopicStore {
  const store: TopicStore = {};
  if (!raw || typeof raw !== "object") return store;
  for (const [chatId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const lanes: LaneThreads = {};
    for (const lane of CHANNEL_LANES) {
      const id = (value as Record<string, unknown>)[lane];
      if (typeof id === "number" && Number.isInteger(id) && id > 0) lanes[lane] = id;
    }
    store[chatId] = lanes;
  }
  return store;
}
