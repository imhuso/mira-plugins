import pluginReadme from "../README.md" with { type: "text" };
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelActionCard,
  type ChannelEditCardOptions,
  type ChannelInboundEvent,
  type ChannelLane,
  type ChannelLaneOptions,
  type ChannelInboundMessage,
  type ChannelMessageRecord,
  type ChannelOutboundMessage,
  type ChannelProvider,
  type ChannelSendResult,
  type ChannelSetupView,
  type ChannelStatus,
  type CommandDefinition,
  type PluginPageContribution,
  type PluginViewBlock,
  type UiLanguage,
} from "@mira/ui-api";
import { Bot, GrammyError, HttpError, InlineKeyboard } from "grammy";
import { renderOutboundTextToTelegramHtml, TELEGRAM_MESSAGE_LIMIT } from "./html-format.ts";
import { ForumTopicRouter, isThreadMissingError } from "./forum-topics.ts";
import { z } from "zod";

export const DEFAULT_TELEGRAM_API_URL = "https://api.telegram.org";
export const TELEGRAM_CHANNEL_ID = "telegram";
export const TELEGRAM_PAGE_ID = "telegram.channel";

const SECRET_BOT_TOKEN_KEY = "botToken";
const STORAGE_OFFSET_KEY = "lastUpdateId";
const STORAGE_LEGACY_MIGRATED_KEY = "legacyTokenMigrated";
const REMOTE_CONTROL_BINDINGS_KV_KEY = "remote_control:bindings_v1";
const CALLBACK_PREFIX = "rc|";
/** `/clear` deletes up to this many message ids below the latest one (Bot API: <48h only); forum lane topics are deleted whole instead. */
const MAX_CLEAR_MESSAGES = 1000;
/** Bot API `deleteMessages` limit per call. */
const DELETE_BATCH_SIZE = 100;

const BOT_COMMANDS_ZH = [
  { command: "secretary", description: "切换回全局秘书对话" },
  { command: "session", description: "切换到指定项目会话 (/session <会话ID>)" },
  { command: "status", description: "查看当前对话目标与待处理事项" },
  { command: "clear", description: "清空秘书对话与本渠道记录（需确认）" },
  { command: "help", description: "查看可用远程控制指令" },
] as const;

const BOT_COMMANDS_EN = [
  { command: "secretary", description: "Switch back to global secretary" },
  { command: "session", description: "Switch to a specific session (/session <id>)" },
  { command: "status", description: "Show current target and pending items" },
  { command: "clear", description: "Clear secretary chat and channel history (confirm)" },
  { command: "help", description: "Show available remote control commands" },
] as const;

const BOT_DESCRIPTION_ZH =
  "Mira 个人助手机器人，支持本人私聊或本人专属群（可按话题分流）的远程控制与统一通知。";
const BOT_DESCRIPTION_EN =
  "Mira personal assistant bot for owner-only remote control and notifications in a private chat or a personal group (optionally split by topics).";
const BOT_SHORT_DESCRIPTION_ZH = "Mira 个人助手（仅限本人）";
const BOT_SHORT_DESCRIPTION_EN = "Mira personal assistant (owner only)";

export const telegramSettingsSchema = z
  .looseObject({
    pollIntervalSeconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .default(2)
      .describe("长轮询连接断开后的重连间隔秒数（1–300）"),
    apiBaseUrl: z
      .string()
      .default(DEFAULT_TELEGRAM_API_URL)
      .describe("Telegram Bot API 基础地址（支持配置自建反代地址）"),
  });

export type TelegramSettings = z.output<typeof telegramSettingsSchema>;

/**
 * Legacy setting keys removed in favour of keychain-only token storage and
 * binding-driven notification targets. They are migrated (token → keychain)
 * and then deleted from the persisted plugin config on activation.
 */
export const TELEGRAM_LEGACY_SETTING_KEYS = [
  "botToken",
  "defaultChatId",
  "enablePolling",
] as const;

interface ScopedAppLike {
  readonly channels: {
    send(
      channelId: string,
      message: ChannelOutboundMessage,
    ): Promise<ChannelSendResult>;
    emitInbound(message: ChannelInboundMessage): ChannelMessageRecord;
    listMessages(options?: {
      readonly channelId?: string;
      readonly limit?: number;
    }): readonly ChannelMessageRecord[];
    notifyUpdated(channelId?: string): void;
  };
  readonly views: {
    invalidate(pageId?: string): void;
  };
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set<T = unknown>(key: string, value: T): Promise<void>;
  };
  readonly secrets?: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly commands?: {
    invoke<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
  };
}

interface AppHostLike {
  forPlugin(pluginId: string): ScopedAppLike;
}

export interface TelegramPluginOptions {
  readonly fetchImpl?: typeof fetch;
  /** Override long-poll server wait seconds (defaults to 20 in background loop, 0 in one-shot `pollUpdates`). */
  readonly longPollTimeoutSeconds?: number;
  /** Start the background long-poll loop automatically when a token exists (default true; tests disable it). */
  readonly autoPoll?: boolean;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "") || DEFAULT_TELEGRAM_API_URL;
}

function sanitizeTelegramError(err: unknown, token: string): string {
  const raw =
    err instanceof GrammyError
      ? err.description
      : err instanceof HttpError
        ? String(err.error ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
  let cleaned = raw.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<REDACTED>");
  if (token) {
    cleaned = cleaned.replaceAll(token, "<REDACTED>");
  }
  return cleaned;
}

const CARD_PRESS_DEDUP_MS = 90_000;

/** Find the label of the pressed inline button by exact callback_data match. */
function findPressedButtonLabel(
  markup: { inline_keyboard?: ReadonlyArray<ReadonlyArray<{ text: string; callback_data?: string }>> } | undefined,
  data: string,
): string | undefined {
  for (const row of markup?.inline_keyboard ?? []) {
    for (const btn of row) {
      if (btn.callback_data === data) return btn.text;
    }
  }
  return undefined;
}

function formatClockHHmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Original body + status line. Telegram counts the 4096 cap in UTF-16 code units, so an over-long
 * body is trimmed from the tail by code units while never splitting a surrogate pair — the title
 * survives and the status line always fits.
 */
export function buildTerminalCardText(original: string | undefined, statusLine: string): string {
  const body = original?.trim() ?? "";
  if (!body) return statusLine.slice(0, TELEGRAM_MESSAGE_LIMIT);
  const sep = "\n\n";
  const room = TELEGRAM_MESSAGE_LIMIT - statusLine.length - sep.length;
  if (room <= 1) return statusLine.slice(0, TELEGRAM_MESSAGE_LIMIT);
  let kept = body.length > room ? body.slice(0, room - 1) : body;
  if (kept.length > 0 && /[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  return `${body.length > room ? `${kept}…` : kept}${sep}${statusLine}`;
}

export function encodeTelegramCallbackData(
  cardId: string,
  actionId: string,
): string {
  const raw = `${CALLBACK_PREFIX}${cardId}|${actionId}`;
  if (Buffer.byteLength(raw, "utf8") <= 64) {
    return raw;
  }
  return Buffer.from(raw, "utf8").subarray(0, 64).toString("utf8");
}

export function decodeTelegramCallbackData(
  data: string,
): { readonly cardId: string; readonly actionId: string } | null {
  if (!data.startsWith(CALLBACK_PREFIX)) return null;
  const rest = data.slice(CALLBACK_PREFIX.length);
  const sep = rest.indexOf("|");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return {
    cardId: rest.slice(0, sep),
    actionId: rest.slice(sep + 1),
  };
}

/**
 * Renders an action card into Telegram HTML.
 * Custom-scheme deep links (`mira://`, `mira-dev://`) are never rendered: phones cannot open
 * them and they bloat every card. The card header already carries a short session id;
 * http(s) links are attached as a URL button by `sendCard`.
 */
export function renderCardToTelegramHtml(card: ChannelActionCard): string {
  const bodyLines = [card.title.trim()];
  if (card.body.trim()) {
    bodyLines.push("", card.body.trim());
  }
  if (card.actions.length === 0) {
    bodyLines.push("", "请在 Mira 中处理。");
  }
  return renderOutboundTextToTelegramHtml(bodyLines.join("\n"));
}

function buildTelegramCardKeyboard(card: ChannelActionCard): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  let rowCount = 0;
  for (const action of card.actions) {
    keyboard.text(
      action.label,
      encodeTelegramCallbackData(card.id, action.id),
    );
    rowCount++;
    if (rowCount >= 2) {
      keyboard.row();
      rowCount = 0;
    }
  }
  if (
    card.deepLink &&
    (card.deepLink.startsWith("https://") ||
      card.deepLink.startsWith("http://"))
  ) {
    if (rowCount > 0) keyboard.row();
    keyboard.url("在 App 中打开", card.deepLink);
  }
  return keyboard;
}

export function createTelegramPlugin(
  options: TelegramPluginOptions = {},
): PluginManifest<typeof telegramSettingsSchema> {
  const fetchFn = options.fetchImpl ?? fetch;
  // Recent card presses for idempotent re-press handling (key: `<chat_id>:<message_id>`, any
  // button on the same card counts as the same press). Process-local; cleared on restart.
  const recentCardPresses = new Map<string, number>();

  return definePlugin({
    id: TELEGRAM_CHANNEL_ID,
    name: "Telegram",
    description: "连接你的 Telegram Bot，绑定本人私聊后即可远程与 Mira 对话、审批卡片并接收任务通知。",
    version: "0.2.0",
    author: "Mira",
    builtin: false,
    essential: false,
    api: "^1",
    requires: ["app"],
    extensionPoints: [
      CHANNEL_CONTRIBUTION_POINT,
      UI_PAGE_CONTRIBUTION_POINT,
      COMMAND_CONTRIBUTION_POINT,
    ],
    readme: pluginReadme,
    settings: telegramSettingsSchema,
    apply(ctx) {
      const app = ctx.service<AppHostLike>("app").forPlugin(TELEGRAM_CHANNEL_ID);
      const legacySecretsService = ctx.tryService<{
        get(refOrId: string): Promise<string | undefined>;
        delete?(refOrId: string): Promise<void>;
      }>("secrets");
      const storeService = ctx.tryService<{
        readonly kv: {
          get<T = unknown>(key: string): Promise<T | undefined>;
        };
      }>("store");

      const inboundSubscribers = new Set<
        (event: ChannelInboundEvent) => void | Promise<void>
      >();

      let cachedSecretToken = "";
      let disposed = false;
      let pollLoopAbort: AbortController | null = null;
      let activeBotKey = "";
      let activeBot: Bot | null = null;
      let configuredBotKey = "";

      const resolveBinding = async (): Promise<{
        readonly peerId: string;
        readonly ownerSenderKeys: readonly string[];
      }> => {
        if (!storeService) return { peerId: "", ownerSenderKeys: [] };
        try {
          const bindings = await storeService.kv.get<
            Record<
              string,
              { readonly peerId?: string; readonly ownerSenderKeys?: unknown }
            >
          >(REMOTE_CONTROL_BINDINGS_KV_KEY);
          const rec = bindings?.[TELEGRAM_CHANNEL_ID];
          return {
            peerId: typeof rec?.peerId === "string" ? rec.peerId.trim() : "",
            ownerSenderKeys: Array.isArray(rec?.ownerSenderKeys)
              ? rec.ownerSenderKeys.filter((k): k is string => typeof k === "string")
              : [],
          };
        } catch {
          return { peerId: "", ownerSenderKeys: [] };
        }
      };

      const resolveDefaultChatId = async (): Promise<string> =>
        (await resolveBinding()).peerId;

      const readLegacyString = (key: string): string => {
        const raw = (ctx.config as Record<string, unknown>)[key];
        return typeof raw === "string" ? raw.trim() : "";
      };

      const hasLegacyKeys = (): boolean =>
        TELEGRAM_LEGACY_SETTING_KEYS.some(
          (k) => (ctx.config as Record<string, unknown>)[k] !== undefined,
        );

      // Latest message id seen per chat. Private-chat ids are sequential, so `/clear` deletes the
      // id range below it; deleteMessages skips ids that are gone or older than 48h.
      const latestMessageIdByChat = new Map<string, number>();
      const noteMessage = (chatId: string, messageId: number): void => {
        if (messageId > (latestMessageIdByChat.get(chatId) ?? 0)) {
          latestMessageIdByChat.set(chatId, messageId);
        }
      };

      let syncingBotProfileKey = "";
      let syncingBotProfilePromise: Promise<void> | null = null;

      const syncBotProfile = async (bot: Bot, botKey: string): Promise<void> => {
        if (!botKey || configuredBotKey === botKey) return;
        if (syncingBotProfilePromise && syncingBotProfileKey === botKey) {
          return syncingBotProfilePromise;
        }
        syncingBotProfileKey = botKey;
        const run = (async () => {
          const [cmdDefault, cmdZh, cmdEn] = await Promise.allSettled([
            bot.api.setMyCommands([...BOT_COMMANDS_ZH]),
            bot.api.setMyCommands([...BOT_COMMANDS_ZH], { language_code: "zh" }),
            bot.api.setMyCommands([...BOT_COMMANDS_EN], { language_code: "en" }),
            bot.api.setMyDescription(BOT_DESCRIPTION_ZH, { language_code: "zh" }),
            bot.api.setMyDescription(BOT_DESCRIPTION_EN, { language_code: "en" }),
            bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION_ZH, {
              language_code: "zh",
            }),
            bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION_EN, {
              language_code: "en",
            }),
          ]);
          if (cmdDefault.status === "fulfilled" && cmdZh.status === "fulfilled" && cmdEn.status === "fulfilled") {
            configuredBotKey = botKey;
          }
        })().finally(() => {
          if (syncingBotProfilePromise === run) {
            syncingBotProfilePromise = null;
            syncingBotProfileKey = "";
          }
        });
        syncingBotProfilePromise = run;
        return run;
      };

      const readKeychainToken = async (): Promise<string> => {
        if (!app.secrets) return "";
        try {
          return (await app.secrets.get(SECRET_BOT_TOKEN_KEY))?.trim() ?? "";
        } catch {
          return "";
        }
      };

      /**
       * One-shot migration of legacy token sources into the plugin keychain:
       * plaintext `botToken`, `secret://` / `secret:` references and the old
       * shared `telegram:botToken` secret entry. Environment variables are no
       * longer read.
       */
      const migrateLegacyToken = async (): Promise<string> => {
        let alreadyMigrated = false;
        try {
          alreadyMigrated = Boolean(
            await app.storage.get<boolean>(STORAGE_LEGACY_MIGRATED_KEY),
          );
        } catch {
          alreadyMigrated = false;
        }
        if (alreadyMigrated) return "";

        const raw = readLegacyString("botToken");
        let legacy = "";
        try {
          if (raw && !raw.startsWith("secret:")) {
            legacy = raw;
          } else if (legacySecretsService) {
            let queryRef = "telegram:botToken";
            if (raw.startsWith("secret://")) {
              queryRef = raw;
            } else if (raw.startsWith("secret:")) {
              queryRef = raw.slice("secret:".length).trim();
            }
            if (queryRef) {
              legacy = (await legacySecretsService.get(queryRef))?.trim() ?? "";
            }
          }
        } catch {
          legacy = "";
        }
        if (legacy && app.secrets) {
          let storedInKeychain = false;
          try {
            await app.secrets.set(SECRET_BOT_TOKEN_KEY, legacy);
            storedInKeychain = true;
          } catch {
            // Keep the in-memory token even when the keychain is unavailable.
          }
          if (storedInKeychain) {
            try {
              await app.storage.set(STORAGE_LEGACY_MIGRATED_KEY, true);
            } catch {
              // Best-effort flag persistence.
            }
            try {
              await legacySecretsService?.delete?.("telegram:botToken");
            } catch {
              // Best-effort cleanup of legacy shared keychain item.
            }
          }
        }
        return legacy;
      };

      /** Drop removed setting keys from the persisted plugin config. */
      const pruneLegacySettings = async (): Promise<void> => {
        if (!hasLegacyKeys() || !app.commands) return;
        for (const key of TELEGRAM_LEGACY_SETTING_KEYS) {
          if ((ctx.config as Record<string, unknown>)[key] === undefined) continue;
          try {
            await app.commands.invoke("plugin.settings.unset", {
              id: TELEGRAM_CHANNEL_ID,
              key,
            });
          } catch {
            console.warn(
              `[telegram] Failed to prune legacy setting key "${key}"`,
            );
          }
        }
      };

      const refreshSecretToken = async () => {
        const stored = await readKeychainToken();
        if (stored) {
          cachedSecretToken = stored;
          return;
        }
        cachedSecretToken = await migrateLegacyToken();
      };

      const resolveToken = (): string => cachedSecretToken;

      let statusState: ChannelStatus = {
        state: resolveToken() ? "connected" : "disconnected",
        pushReachable: Boolean(resolveToken()),
        updatedAt: Date.now(),
      };

      const updateStatus = (next: ChannelStatus) => {
        statusState = {
          ...next,
          pushReachable: next.state === "connected",
          updatedAt: Date.now(),
        };
        app.channels.notifyUpdated(TELEGRAM_CHANNEL_ID);
        app.views.invalidate(TELEGRAM_PAGE_ID);
      };

      // Lane → forum topic mapping of the bound group; hint changes refresh the views.
      const forumTopics = new ForumTopicRouter(app.storage, () => {
        app.channels.notifyUpdated(TELEGRAM_CHANNEL_ID);
      });

      /**
       * Runs `send` in the lane's forum topic. A topic deleted in Telegram is recreated once and
       * the send retried; any other failure propagates unchanged.
       */
      const sendInLane = async <T>(
        bot: Bot,
        chatId: string,
        lane: ChannelLane,
        send: (threadOptions: { message_thread_id?: number }) => Promise<T>,
      ): Promise<T> => {
        const threadId = await forumTopics.threadFor(bot.api, chatId, lane);
        if (threadId === undefined) return send({});
        try {
          return await send({ message_thread_id: threadId });
        } catch (err) {
          if (!isThreadMissingError(sanitizeTelegramError(err, ""))) throw err;
          const recreated = await forumTopics.recreate(bot.api, chatId, lane);
          return send(recreated === undefined ? {} : { message_thread_id: recreated });
        }
      };

      const emitInboundEvent = (event: ChannelInboundEvent) => {
        for (const sub of inboundSubscribers) {
          void Promise.resolve(sub(event)).catch(() => {});
        }
      };

      const getOrCreateBot = (): { bot: Bot; token: string } | null => {
        const token = resolveToken();
        if (!token) return null;
        const apiRoot = normalizeBaseUrl(ctx.config.apiBaseUrl);
        const key = `${apiRoot}::${token}`;
        if (activeBot && activeBotKey === key) {
          return { bot: activeBot, token };
        }

        const bot = new Bot(token, {
          client: {
            apiRoot,
            fetch: fetchFn,
            baseFetchConfig: {},
          },
        });

        const handleInboundMessage = async (gctx: {
          readonly update: { readonly update_id: number };
          readonly message?: {
            readonly message_id: number;
            readonly date?: number;
            readonly text?: string;
            readonly caption?: string;
            readonly chat: {
              readonly id: number | string;
              readonly type?: string;
            };
            readonly message_thread_id?: number;
            readonly is_topic_message?: boolean;
            readonly from?: {
              readonly id: number;
              readonly is_bot?: boolean;
              readonly username?: string;
              readonly first_name?: string;
              readonly last_name?: string;
            };
            readonly sender_chat?: { readonly id: number | string };
            readonly forward_origin?: unknown;
            readonly forward_from?: unknown;
            readonly forward_from_chat?: unknown;
            readonly forward_date?: number;
            readonly is_automatic_forward?: boolean;
            readonly reply_to_message?: {
              readonly from?: { readonly id: number };
            };
            readonly external_reply?: unknown;
            readonly quote?: unknown;
          };
        }) => {
          const msg = gctx.message;
          const text = (msg?.text ?? msg?.caption ?? "").trim();
          if (!msg || !text) return;
          const chatId = String(msg.chat.id);
          noteMessage(chatId, msg.message_id);
          // Private chats always reach Core (bind codes included). Groups only when this exact
          // chat is the bound peer; Core decides per message whether the sender is the owner.
          // Fail closed when chat.type is absent.
          const isGroup =
            msg.chat.type === "group" || msg.chat.type === "supergroup";
          if (msg.chat.type !== "private") {
            if (!isGroup) return;
            const bound = await resolveBinding();
            if (!bound.peerId || bound.peerId !== chatId) return;
          }

          const senderId = msg.from ? String(msg.from.id) : undefined;
          // Anonymous group admins post as the chat itself (`sender_chat.id === chat.id`).
          const anonymousAdmin =
            isGroup && msg.sender_chat !== undefined && String(msg.sender_chat.id) === chatId;
          const senderKey = anonymousAdmin
            ? `anon-admin:${chatId}`
            : senderId
              ? `user:${senderId}`
              : undefined;
          // Bot user id is the numeric prefix of its token (`<id>:<secret>`).
          const botId = Number(token.split(":")[0]);
          const forwarded = Boolean(
            msg.forward_origin ||
              msg.forward_from ||
              msg.forward_from_chat ||
              msg.forward_date ||
              msg.is_automatic_forward,
          );
          const quoted = Boolean(
            msg.quote ||
              msg.external_reply ||
              (msg.reply_to_message &&
                msg.reply_to_message.from?.id !== botId),
          );
          // Anonymous admins arrive as `@GroupAnonymousBot`; keep the username so Core can match
          // the identity recorded at bind time (legacy group-binding migration).
          const senderName = msg.from?.username
            ? `@${msg.from.username}`
            : [msg.from?.first_name, msg.from?.last_name]
                .filter(Boolean)
                .join(" ") || "Telegram User";
          const timestamp = (msg.date ?? Math.floor(Date.now() / 1000)) * 1000;
          // Messages in General carry no topic; only a mapped topic tags the lane.
          const lane =
            isGroup && msg.is_topic_message === true && msg.message_thread_id !== undefined
              ? await forumTopics.laneOf(chatId, msg.message_thread_id)
              : undefined;

          app.channels.emitInbound({
            id: `tg_${gctx.update.update_id}_${msg.message_id}`,
            channelId: TELEGRAM_CHANNEL_ID,
            target: chatId,
            ...(senderId ? { senderId } : {}),
            senderName,
            text,
            timestamp,
            metadata: {
              updateId: gctx.update.update_id,
              messageId: msg.message_id,
            },
          });

          emitInboundEvent({
            kind: "text",
            channelId: TELEGRAM_CHANNEL_ID,
            peerId: chatId,
            ...(senderId ? { senderId } : {}),
            senderName,
            text,
            messageId: String(msg.message_id),
            ...(senderKey ? { senderKey } : {}),
            chatType: isGroup ? "group" : "private",
            ...(lane ? { lane } : {}),
            ...(forwarded ? { forwarded: true } : {}),
            ...(quoted ? { quoted: true } : {}),
            ...(msg.from?.is_bot && !anonymousAdmin ? { senderIsBot: true } : {}),
            timestamp,
          });
        };

        bot.on("message:text", async (gctx) => {
          await handleInboundMessage(gctx);
        });
        bot.on("message:caption", async (gctx) => {
          await handleInboundMessage(gctx);
        });

        bot.on("my_chat_member", async (gctx) => {
          const chat = gctx.myChatMember.chat;
          if (chat.type === "private") return;
          const bound = await resolveBinding();
          if (bound.peerId && bound.peerId === String(chat.id)) return;
          const nextStatus = gctx.myChatMember.new_chat_member.status;
          if (nextStatus !== "left" && nextStatus !== "kicked") {
            await gctx.api.leaveChat(chat.id).catch(() => {});
          }
        });

        bot.on("callback_query:data", async (gctx) => {
          const cq = gctx.callbackQuery;
          const parsed = decodeTelegramCallbackData(cq.data);
          // Exactly one answer per query: every control path below acks once.
          let answered = false;
          const answer = async (text?: string): Promise<void> => {
            if (answered) return;
            answered = true;
            await gctx
              .answerCallbackQuery(text === undefined ? undefined : { text })
              .catch(() => {});
          };
          if (!parsed || !cq.message) {
            await answer();
            return;
          }
          const chatType = cq.message.chat.type;
          const peerId = String(cq.message.chat.id);
          const senderId = String(cq.from.id);
          // A failing binding lookup must never leave the press unanswered.
          const bound = await resolveBinding().catch(() => ({
            peerId: "",
            ownerSenderKeys: [] as string[],
          }));
          // Unauthorized presses get a silent ack only; never touch the message.
          if (!bound.peerId || peerId !== bound.peerId) {
            await answer();
            return;
          }
          let senderKey = `user:${senderId}`;
          if (chatType === "private") {
            if (senderId !== bound.peerId) {
              await answer();
              return;
            }
          } else if (chatType === "group" || chatType === "supergroup") {
            // Group buttons: only the recorded owner account may press them.
            // Callbacks always carry the real user, even when the owner posts as an
            // anonymous admin; such a presser counts as owner only if Telegram
            // confirms they administer the bound chat.
            const anonKey = `anon-admin:${peerId}`;
            if (bound.ownerSenderKeys.includes(`user:${senderId}`)) {
              senderKey = `user:${senderId}`;
            } else if (bound.ownerSenderKeys.includes(anonKey)) {
              const member = await gctx.api
                .getChatMember(cq.message.chat.id, cq.from.id)
                .catch(() => undefined);
              if (member?.status !== "creator" && member?.status !== "administrator") {
                await answer();
                return;
              }
              senderKey = anonKey;
            } else {
              await answer();
              return;
            }
          } else {
            await answer();
            return;
          }

          // Idempotent re-press: a second press on the same card (any button) within the window is
          // acknowledged only — the first press already consumed the keyboard.
          const pressKey = `${cq.message.chat.id}:${cq.message.message_id}`;
          const pressedAt = Date.now();
          const prevPress = recentCardPresses.get(pressKey);
          if (prevPress !== undefined && pressedAt - prevPress < CARD_PRESS_DEDUP_MS) {
            await answer("已处理，无需重复操作");
            return;
          }
          recentCardPresses.set(pressKey, pressedAt);
          if (recentCardPresses.size > 200) {
            for (const [k, t] of recentCardPresses) {
              if (pressedAt - t >= CARD_PRESS_DEDUP_MS) recentCardPresses.delete(k);
            }
          }

          // Acknowledge the press and flip the card to a terminal state in place, independent of
          // whether Core can still edit it (Core keeps message refs in memory only). Core's
          // authoritative result (`✓ 已处理 …`, `⚠️ 处理失败 …` or an expiry notice) overwrites
          // this line when it can reach the message.
          const label = findPressedButtonLabel(cq.message.reply_markup, cq.data) ?? "该操作";
          await answer(`已提交：${label}`);
          const originalText = "text" in cq.message ? cq.message.text : undefined;
          const terminalEdit =
            originalText === undefined
              ? // Media cards carry a caption that `editMessageText` cannot rewrite: strip the
                // buttons so the press cannot be repeated and leave the caption intact.
                gctx.api.editMessageReplyMarkup(cq.message.chat.id, cq.message.message_id, {
                  reply_markup: { inline_keyboard: [] },
                })
              : gctx.api.editMessageText(
                  cq.message.chat.id,
                  cq.message.message_id,
                  buildTerminalCardText(
                    originalText,
                    `✓ 已选择：${label} · ${formatClockHHmm(new Date(pressedAt))}`,
                  ),
                  { reply_markup: { inline_keyboard: [] } },
                );
          await terminalEdit.catch((err: unknown) => {
            const reason = sanitizeTelegramError(err, token);
            if (!/message is not modified/i.test(reason)) {
              console.warn(
                `[telegram] failed to mark card as handled: chat_id=${cq.message?.chat.id} message_id=${cq.message?.message_id} reason=${reason}`,
              );
            }
          });

          const senderName = cq.from.username
            ? `@${cq.from.username}`
            : [cq.from.first_name, cq.from.last_name]
                .filter(Boolean)
                .join(" ") || "Telegram User";

          emitInboundEvent({
            kind: "action",
            channelId: TELEGRAM_CHANNEL_ID,
            peerId,
            senderId,
            senderKey,
            senderName,
            cardId: parsed.cardId,
            actionId: parsed.actionId,
            ...(cq.message
              ? { messageRef: String(cq.message.message_id) }
              : {}),
            callbackId: cq.id,
            timestamp: Date.now(),
          });
        });

        activeBot = bot;
        activeBotKey = key;
        return { bot, token };
      };

      let initialTokenReady: Promise<void> = Promise.resolve();

      const testConnection = async (): Promise<{
        readonly ok: boolean;
        readonly account?: string;
        readonly message: string;
      }> => {
        await initialTokenReady;
        const entry = getOrCreateBot();
        if (!entry) {
          const msg = "尚未配置 Telegram Bot Token";
          updateStatus({ state: "disconnected", error: msg });
          return { ok: false, message: msg };
        }
        try {
          const me = await entry.bot.api.getMe();
          await syncBotProfile(entry.bot, activeBotKey);
          const account = me.username
            ? `@${me.username}`
            : (me.first_name ?? String(me.id));
          updateStatus({ state: "connected", account });
          return {
            ok: true,
            account,
            message: `已连接 Telegram Bot：${account}`,
          };
        } catch (err) {
          const msg = sanitizeTelegramError(err, entry.token);
          updateStatus({ state: "error", error: msg });
          return { ok: false, message: msg };
        }
      };

      const sendMessage = async (
        message: ChannelOutboundMessage,
      ): Promise<ChannelSendResult> => {
        await initialTokenReady;
        const chatId =
          (message.target ?? "").trim() || (await resolveDefaultChatId());
        if (!chatId) {
          return {
            ok: false,
            error: "缺少目标 Chat ID（请先绑定本人私聊）",
          };
        }
        const entry = getOrCreateBot();
        if (!entry) {
          return { ok: false, target: chatId, error: "尚未配置 Telegram Bot Token" };
        }
        try {
          const replyId = message.replyTo ? Number(message.replyTo) : Number.NaN;
          const htmlText = renderOutboundTextToTelegramHtml(message.text, message.format);
          const wantReply = Number.isInteger(replyId) && replyId > 0;
          const doSend = (withReply: boolean) =>
            sendInLane(entry.bot, chatId, message.lane ?? "secretary", (thread) =>
              entry.bot.api.sendMessage(chatId, htmlText, {
                parse_mode: "HTML" as const,
                ...thread,
                ...(wantReply && withReply
                  ? { reply_parameters: { message_id: replyId } }
                  : {}),
              }),
            );
          let sent;
          try {
            sent = await doSend(true);
          } catch (err) {
            // When the original message was deleted or cannot be referenced, fall back to a plain message so the reply is not lost.
            const detail = err instanceof Error ? err.message : String(err);
            if (!wantReply || !/replied message not found|message to be replied not found/i.test(detail)) {
              throw err;
            }
            sent = await doSend(false);
          }
          if (statusState.state !== "connected") {
            updateStatus({ ...statusState, state: "connected", error: undefined });
          } else {
            app.views.invalidate(TELEGRAM_PAGE_ID);
          }
          noteMessage(String(sent.chat.id), sent.message_id);
          return {
            ok: true,
            messageId: String(sent.message_id),
            target: String(sent.chat.id),
          };
        } catch (err) {
          const error = sanitizeTelegramError(err, entry.token);
          updateStatus({ ...statusState, state: "error", error });
          return { ok: false, target: chatId, error };
        }
      };

      const sendCard = async (
        target: string,
        card: ChannelActionCard,
        options?: ChannelLaneOptions,
      ): Promise<ChannelSendResult> => {
        await initialTokenReady;
        const chatId = target.trim() || (await resolveDefaultChatId());
        if (!chatId) {
          return { ok: false, error: "缺少目标 Chat ID" };
        }
        const entry = getOrCreateBot();
        if (!entry) {
          return { ok: false, target: chatId, error: "尚未配置 Telegram Bot Token" };
        }

        const keyboard = buildTelegramCardKeyboard(card);

        try {
          const sent = await sendInLane(entry.bot, chatId, options?.lane ?? "secretary", (thread) =>
            entry.bot.api.sendMessage(chatId, renderCardToTelegramHtml(card), {
              parse_mode: "HTML" as const,
              ...thread,
              ...(keyboard.inline_keyboard.length > 0
                ? { reply_markup: keyboard }
                : {}),
            }),
          );
          if (statusState.state !== "connected") {
            updateStatus({ ...statusState, state: "connected", error: undefined });
          }
          noteMessage(String(sent.chat.id), sent.message_id);
          return {
            ok: true,
            messageId: String(sent.message_id),
            target: String(sent.chat.id),
          };
        } catch (err) {
          const error = sanitizeTelegramError(err, entry.token);
          updateStatus({ ...statusState, state: "error", error });
          return { ok: false, target: chatId, error };
        }
      };

      const editCard = async (
        target: string,
        messageRef: string,
        updatedText: string,
        options?: ChannelEditCardOptions,
      ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
        const entry = getOrCreateBot();
        if (!entry) {
          return { ok: false, error: "尚未配置 Telegram Bot Token" };
        }
        const msgId = Number(messageRef);
        if (!Number.isInteger(msgId) || msgId <= 0) {
          return { ok: false, error: `Invalid Telegram message_id "${messageRef}"` };
        }
        const activeCard = options?.card;
        const html = activeCard
          ? renderCardToTelegramHtml(activeCard)
          : renderOutboundTextToTelegramHtml(updatedText);
        const keyboard = activeCard ? buildTelegramCardKeyboard(activeCard) : undefined;
        const replyMarkup =
          keyboard && keyboard.inline_keyboard.length > 0
            ? keyboard
            : { inline_keyboard: [] };
        try {
          await entry.bot.api.editMessageText(
            target,
            msgId,
            html,
            {
              parse_mode: "HTML" as const,
              reply_markup: replyMarkup,
            },
          );
          return { ok: true };
        } catch (err) {
          const error = sanitizeTelegramError(err, entry.token);
          // Telegram returns "message is not modified" if already edited; treat as success.
          if (error.toLowerCase().includes("message is not modified")) {
            return { ok: true };
          }
          return { ok: false, error };
        }
      };

      const sendTyping = async (target: string, options?: ChannelLaneOptions): Promise<void> => {
        await initialTokenReady;
        const entry = getOrCreateBot();
        const chatId = target.trim();
        if (!entry || !chatId) return;
        const threadId = await forumTopics
          .threadFor(entry.bot.api, chatId, options?.lane ?? "secretary")
          .catch(() => undefined);
        await entry.bot.api
          .sendChatAction(chatId, "typing", threadId === undefined ? {} : { message_thread_id: threadId })
          .catch(() => {});
      };

      const syncTopics = async (target: string) => {
        await initialTokenReady;
        const entry = getOrCreateBot();
        const chatId = target.trim();
        if (!entry || !chatId) return forumTopics.view(chatId);
        return forumTopics.sync(entry.bot.api, chatId);
      };

      const clearChat = async (
        target: string,
      ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
        const entry = getOrCreateBot();
        if (!entry) return { ok: false, error: "尚未配置 Telegram Bot Token" };
        const chatId = target.trim();
        // Forum groups: drop and recreate the lane topics, which removes their whole history.
        await forumTopics.reset(entry.bot.api, chatId);
        const latest = latestMessageIdByChat.get(chatId) ?? 0;
        if (!chatId || latest <= 0) return { ok: true };
        const lowest = Math.max(1, latest - MAX_CLEAR_MESSAGES + 1);
        for (let end = latest; end >= lowest; end -= DELETE_BATCH_SIZE) {
          const ids: number[] = [];
          for (let id = end; id > end - DELETE_BATCH_SIZE && id >= lowest; id--) ids.push(id);
          // Missing / >48h ids are skipped by Telegram; a batch fails only when none are deletable.
          await entry.bot.api.deleteMessages(chatId, ids).catch(() => {});
        }
        latestMessageIdByChat.delete(chatId);
        return { ok: true };
      };

      const pollUpdates = async (
        waitSeconds = 0,
        signal?: AbortSignal,
      ): Promise<{
        readonly ok: boolean;
        readonly received: number;
        readonly message: string;
      }> => {
        const entry = getOrCreateBot();
        if (!entry) {
          return {
            ok: false,
            received: 0,
            message: "尚未配置 Telegram Bot Token",
          };
        }

        const prevOffset =
          (await app.storage.get<number>(STORAGE_OFFSET_KEY)) ?? 0;
        try {
          if (!entry.bot.isInited()) {
            await entry.bot.init();
          }
          await syncBotProfile(entry.bot, activeBotKey);
          const updates = await entry.bot.api.getUpdates(
            {
              ...(prevOffset > 0 ? { offset: prevOffset + 1 } : {}),
              timeout: waitSeconds,
              allowed_updates: ["message", "callback_query", "my_chat_member"],
            },
            signal as unknown as Parameters<typeof entry.bot.api.getUpdates>[1],
          );

          let maxUpdateId = prevOffset;
          for (const update of updates) {
            if (update.update_id > maxUpdateId) {
              maxUpdateId = update.update_id;
            }
            await entry.bot.handleUpdate(update);
          }

          if (maxUpdateId > prevOffset) {
            await app.storage.set(STORAGE_OFFSET_KEY, maxUpdateId);
          }
          if (updates.length > 0) {
            app.views.invalidate(TELEGRAM_PAGE_ID);
          }
          if (statusState.state !== "connected") {
            updateStatus({ ...statusState, state: "connected", error: undefined });
          }
          return {
            ok: true,
            received: updates.length,
            message:
              updates.length > 0
                ? `已处理 ${updates.length} 条 Telegram 更新`
                : "暂无新的 Telegram 消息",
          };
        } catch (err) {
          if (signal?.aborted) {
            return { ok: true, received: 0, message: "轮询已停止" };
          }
          const msg = sanitizeTelegramError(err, entry.token);
          updateStatus({ ...statusState, state: "error", error: msg });
          return { ok: false, received: 0, message: msg };
        }
      };

      const stopPollingLoop = () => {
        if (pollLoopAbort) {
          pollLoopAbort.abort();
          pollLoopAbort = null;
        }
      };

      const ensurePollingLoop = () => {
        stopPollingLoop();
        if (disposed || options.autoPoll === false || !resolveToken()) {
          return;
        }
        const controller = new AbortController();
        pollLoopAbort = controller;
        const waitSec = options.longPollTimeoutSeconds ?? 20;

        void (async () => {
          let backoffMs = Math.max(1, ctx.config.pollIntervalSeconds) * 1000;
          while (!controller.signal.aborted && !disposed) {
            const res = await pollUpdates(waitSec, controller.signal);
            if (controller.signal.aborted || disposed) break;
            if (res.ok) {
              backoffMs = Math.max(1, ctx.config.pollIntervalSeconds) * 1000;
              if (waitSec === 0) {
                await new Promise((r) => setTimeout(r, backoffMs));
              }
            } else {
              await new Promise((r) => setTimeout(r, backoffMs));
              backoffMs = Math.min(30_000, backoffMs * 2);
            }
          }
        })();
      };

      initialTokenReady = refreshSecretToken();
      void initialTokenReady.then(async () => {
        if (disposed) return;
        statusState = {
          ...statusState,
          state: resolveToken() ? "connected" : "disconnected",
          pushReachable: Boolean(resolveToken()),
          updatedAt: Date.now(),
        };
        ensurePollingLoop();
        app.channels.notifyUpdated(TELEGRAM_CHANNEL_ID);
        if (resolveToken()) {
          void testConnection().catch(() => {});
          const bound = (await resolveBinding()).peerId;
          if (bound) void syncTopics(bound).catch(() => {});
        }
        // Only drop the plaintext token once it is safely stored in the keychain.
        if (!readLegacyString("botToken") || (await readKeychainToken())) {
          await pruneLegacySettings();
        }
      });

      ctx.onConfig(() => {
        void refreshSecretToken().then(() => {
          if (disposed) return;
          updateStatus({
            ...statusState,
            state: resolveToken() ? "connected" : "disconnected",
            error: undefined,
          });
          ensurePollingLoop();
        });
      });

      ctx.onDispose(() => {
        disposed = true;
        stopPollingLoop();
        inboundSubscribers.clear();
      });

      const provider: ChannelProvider = {
        id: TELEGRAM_CHANNEL_ID,
        name: "Telegram",
        description: "Telegram Bot 通知与双向远程控制通道",
        icon: "send",
        caps: {
          buttons: true,
          proactive: true,
        },
        setup(language: UiLanguage): ChannelSetupView {
          const zh = language === "zh";
          return {
            configured: Boolean(resolveToken()),
            label: "Bot Token",
            guide: zh
              ? "在 Telegram 向 @BotFather 发送 /newbot 创建机器人，将获得的 Bot Token 粘贴到下方（仅存入系统钥匙串，保存后自动开启消息接收）。"
              : "Send /newbot to @BotFather in Telegram, then paste the Bot Token below. It is stored only in your system keychain and polling starts automatically.",
            placeholder: "123456789:ABCdefGHIjklMNOpqrSTUvwxYZ",
            saveCommand: "telegram.setToken",
            clearCommand: "telegram.clearToken",
          };
        },
        status: () => statusState,
        send: (msg) => sendMessage(msg),
        sendCard: (target, card, options) => sendCard(target, card, options),
        editCard: (target, messageRef, updatedText, options) =>
          editCard(target, messageRef, updatedText, options),
        sendTyping: (target, options) => sendTyping(target, options),
        topics: (target) => forumTopics.view(target.trim()),
        syncTopics: (target) => syncTopics(target),
        clearChat: (target) => clearChat(target),
        onInbound(handler) {
          inboundSubscribers.add(handler);
          // Long polling runs whenever a token exists (no separate toggle).
          if (!pollLoopAbort && resolveToken()) {
            ensurePollingLoop();
          }
          return () => {
            inboundSubscribers.delete(handler);
          };
        },
        async listTargets() {
          const boundId = (await resolveBinding()).peerId;
          return boundId
            ? [{ id: boundId, name: `已绑定私聊 (${boundId})` }]
            : [];
        },
      };
      ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);

      const page: PluginPageContribution = {
        id: TELEGRAM_PAGE_ID,
        pluginId: TELEGRAM_CHANNEL_ID,
        slot: UI_PAGE_CONTRIBUTION_POINT,
        scope: "global",
        title: "Telegram",
        description: "发送 Telegram 消息并查看通道动态",
        icon: "send",
        order: 30,
        async render() {
          const hasToken = Boolean(resolveToken());
          const recent = app.channels.listMessages({
            channelId: TELEGRAM_CHANNEL_ID,
            limit: 30,
          });
          const blocks: PluginViewBlock[] = [];

          if (!hasToken) {
            blocks.push({
              type: "notice",
              tone: "warning",
              title: "尚未配置 Telegram Bot Token",
              message:
                "请在「设置 → 远程访问与设备」配置从 @BotFather 获取的 Bot Token 并生成绑定码完成本人私聊绑定（或运行 mira telegram setToken --key-stdin）。",
            });
          }

          blocks.push({
            type: "key-value",
            title: "通道状态",
            entries: [
              {
                label: "连接状态",
                value:
                  statusState.state === "connected"
                    ? "已就绪"
                    : statusState.state === "error"
                      ? `异常：${statusState.error ?? "未知错误"}`
                      : "未配置",
              },
              {
                label: "Bot 账号",
                value:
                  statusState.account ??
                  (hasToken ? "点击「测试连接」验证" : "未连接"),
                mono: true,
              },
            ],
          });


          blocks.push({
            type: "list",
            title: "最近消息记录",
            emptyMessage: "暂无收发记录",
            items: recent
              .slice()
              .reverse()
              .map((m) => ({
                id: m.id,
                title: m.text,
                subtitle:
                  m.direction === "inbound"
                    ? `来自 ${m.senderName ?? "Telegram"} · Chat ${m.target}`
                    : `发送至 Chat ${m.target}`,
                badges: [
                  {
                    label: m.direction === "inbound" ? "收到" : "发出",
                    tone: m.direction === "inbound" ? "brand" : "success",
                  },
                ],
                meta: new Date(m.timestamp).toLocaleTimeString(),
              })),
          });

          return {
            title: "Telegram",
            subtitle: statusState.account
              ? `Bot ${statusState.account} · 消息与远程控制通道`
              : "Telegram Bot 消息与远程控制通道",
            headerActions: [
              {
                id: "test-connection",
                label: "测试连接",
                icon: "globe",
                variant: "default",
                disabled: !hasToken,
              },
              {
                id: "poll-now",
                label: "拉取消息",
                icon: "refresh-cw",
                variant: "default",
                disabled: !hasToken,
              },
              {
                id: "open-settings",
                label: "设置",
                icon: "settings",
                variant: "ghost",
              },
            ],
            blocks,
          };
        },
        async onAction(actionId, payload) {
          if (actionId === "open-settings") {
            return {
              ok: true,
              refresh: false,
              navigate: { kind: "plugin-settings", pluginId: "telegram" },
            };
          }
          if (actionId === "test-connection") {
            const res = await testConnection();
            return {
              ok: res.ok,
              message: res.message,
              tone: res.ok ? "success" : "danger",
            };
          }
          if (actionId === "poll-now") {
            const res = await pollUpdates(0);
            return {
              ok: res.ok,
              message: res.message,
              tone: res.ok ? "success" : "danger",
            };
          }
          if (actionId === "send") {
            const text = String(payload.text ?? "").trim();
            if (!text) {
              return { ok: false, message: "请输入消息内容", tone: "warning" };
            }
            const target =
              typeof payload.target === "string" &&
              payload.target.trim().length > 0
                ? payload.target.trim()
                : undefined;
            const res = await app.channels.send(TELEGRAM_CHANNEL_ID, {
              text,
              ...(target ? { target } : {}),
            });
            return {
              ok: res.ok,
              message: res.ok
                ? "消息已发送至 Telegram"
                : (res.error ?? "发送失败"),
              tone: res.ok ? "success" : "danger",
            };
          }
          return {
            ok: false,
            message: `未知操作：${actionId}`,
            tone: "warning",
          };
        },
      };
      ctx.contribute(UI_PAGE_CONTRIBUTION_POINT, page);

      const testCmd: CommandDefinition = {
        id: "telegram.test",
        domain: "telegram",
        action: "test",
        kind: "command",
        description: "Verify Telegram Bot Token connectivity via getMe",
        inputSchema: { type: "object", properties: {} },
        handler: () => testConnection(),
      };

      const pollCmd: CommandDefinition = {
        id: "telegram.poll",
        domain: "telegram",
        action: "poll",
        kind: "command",
        description: "Pull pending inbound messages and button callbacks from Telegram Bot API once",
        inputSchema: { type: "object", properties: {} },
        handler: () => pollUpdates(0),
      };

      const setTokenCmd: CommandDefinition = {
        id: "telegram.setToken",
        domain: "telegram",
        action: "setToken",
        kind: "command",
        description: "Store Telegram Bot Token in the system keychain",
        positionalArgs: ["apiKey"],
        inputSchema: {
          type: "object",
          properties: {
            apiKey: {
              type: "string",
              description: "Telegram Bot Token (or pass via --key-stdin)",
            },
          },
          required: ["apiKey"],
        },
        handler: async (params) => {
          const raw =
            params && typeof params === "object" && "apiKey" in params
              ? String((params as { apiKey?: unknown }).apiKey ?? "").trim()
              : "";
          if (!raw) {
            throw new Error("Bot token cannot be empty");
          }
          await initialTokenReady;
          const apiRoot = normalizeBaseUrl(ctx.config.apiBaseUrl);
          const candidateBot = new Bot(raw, {
            client: {
              apiRoot,
              fetch: fetchFn,
              baseFetchConfig: {},
            },
          });
          let me: Awaited<ReturnType<Bot["api"]["getMe"]>>;
          try {
            me = await candidateBot.api.getMe();
          } catch (err) {
            const msg = sanitizeTelegramError(err, raw);
            if (!resolveToken()) {
              updateStatus({ state: "error", error: msg });
            }
            return { ok: false, message: msg };
          }
          if (app.secrets) {
            await app.secrets.set(SECRET_BOT_TOKEN_KEY, raw);
          }
          cachedSecretToken = raw;
          activeBot = null;
          activeBotKey = "";
          configuredBotKey = "";
          const entry = getOrCreateBot();
          if (entry) {
            await syncBotProfile(entry.bot, activeBotKey);
          }
          const account = me.username
            ? `@${me.username}`
            : (me.first_name ?? String(me.id));
          updateStatus({ state: "connected", account });
          ensurePollingLoop();
          return {
            ok: true,
            account,
            message: `已连接 Telegram Bot：${account}`,
          };
        },
      };
      const clearTokenCmd: CommandDefinition = {
        id: "telegram.clearToken",
        domain: "telegram",
        action: "clearToken",
        kind: "command",
        description: "Remove the stored Telegram Bot Token from the keychain",
        inputSchema: { type: "object", properties: {} },
        handler: async () => {
          if (app.secrets) await app.secrets.delete(SECRET_BOT_TOKEN_KEY);
          try {
            await app.storage.set(STORAGE_LEGACY_MIGRATED_KEY, true);
          } catch {
            // Best-effort guard against legacy resurrection.
          }
          try {
            await legacySecretsService?.delete?.("telegram:botToken");
          } catch {
            // Best-effort cleanup of legacy shared keychain item.
          }
          cachedSecretToken = "";
          activeBot = null;
          activeBotKey = "";
          configuredBotKey = "";
          stopPollingLoop();
          updateStatus({ state: "disconnected", account: undefined, error: undefined });
          return { ok: true, configured: false };
        },
      };

      const tokenStatusCmd: CommandDefinition = {
        id: "telegram.tokenStatus",
        domain: "telegram",
        action: "tokenStatus",
        kind: "query",
        description: "Report whether a Telegram Bot Token is configured and the bot account",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({
          configured: Boolean(resolveToken()),
          state: statusState.state,
          ...(statusState.account ? { account: statusState.account } : {}),
          ...(statusState.error ? { error: statusState.error } : {}),
        }),
      };

      ctx.contribute(COMMAND_CONTRIBUTION_POINT, testCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, pollCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, setTokenCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, clearTokenCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, tokenStatusCmd);
    },
  });
}

export const telegramPlugin = createTelegramPlugin();
export default telegramPlugin;
