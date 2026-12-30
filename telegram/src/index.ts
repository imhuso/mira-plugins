import pluginReadme from "../README.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { randomBytes } from "node:crypto";
import { definePlugin, type PluginLocale, type PluginLocales, type PluginManifest } from "@mira/kernel";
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
import { Bot, GrammyError, HttpError, InlineKeyboard, InputFile } from "grammy";
import {
  renderMarkdownToReadablePlain,
  renderMarkdownToTelegramHtml,
  renderOutboundTextToTelegramHtml,
  renderPlainTextToTelegramHtml,
  stripMiraDeepLinks,
  TELEGRAM_MESSAGE_LIMIT,
} from "./html-format.ts";
import {
  buildContextEntry,
  buildTelegramOutboundChunks,
  clampInt,
  contextTopicKeyOf,
  DEFAULT_MAX_BATCH_TEXT_CHARS,
  DEFAULT_MAX_BATCH_WAIT_MS,
  isTelegramCommandText,
  isTelegramHtmlParseError,
  isTelegramReplyNotFoundError,
  MAX_CONTEXT_SIZE,
  MAX_CONTEXT_TOTAL_CHARS,
  MAX_DEBOUNCE_SECONDS,
  MAX_MIN_INTERVAL_SECONDS,
  mergeRecentContexts,
  sliceByCodeUnitsSafe,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_SAFE_CHUNK_SIZE,
  trimRecentContext,
  validateOutboundImages,
  type InboundContextEntry,
  type OutboundImageInput,
} from "./group-features.ts";
import { ForumTopicRouter, FORUM_TOPICS_STORAGE_KEY, isThreadMissingError } from "./forum-topics.ts";
import { z } from "zod";

export {
  MAX_CONTEXT_SIZE,
  MAX_OUTBOUND_IMAGE_BYTES,
  MAX_OUTBOUND_IMAGES,
  MAX_OUTBOUND_IMAGES_TOTAL_BYTES,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_SAFE_CHUNK_SIZE,
  type InboundContextEntry,
  type OutboundImageInput,
} from "./group-features.ts";

export const DEFAULT_TELEGRAM_API_URL = "https://api.telegram.org";
export const TELEGRAM_CHANNEL_ID = "telegram";
export const TELEGRAM_PAGE_ID = "telegram.channel";
export const TELEGRAM_SECOND_CHANNEL_ID = "telegram-2";

const SECRET_BOT_TOKEN_KEY = "botToken";
const STORAGE_OFFSET_KEY = "lastUpdateId";
const STORAGE_LEGACY_MIGRATED_KEY = "legacyTokenMigrated";
const SECRET_BOT_TOKEN_SECOND_KEY = "botToken2";
const STORAGE_OFFSET_SECOND_KEY = "lastUpdateId2";
const STORAGE_SECOND_BOT_DISABLED_KEY = "secondBotDisabled";
const FORUM_TOPICS_SECOND_STORAGE_KEY = "forum_topics_v1_2";
const REMOTE_CONTROL_BINDINGS_KV_KEY = "remote_control:bindings_v1";

type TranslateFn = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const TELEGRAM_LOCALES: PluginLocales = { en, "zh-CN": zhCN };

function findLocale(language: string): PluginLocale | undefined {
  if (TELEGRAM_LOCALES[language]) return TELEGRAM_LOCALES[language];
  const base = language.toLowerCase().split("-")[0];
  const tag = Object.keys(TELEGRAM_LOCALES).find(
    (key) => key.toLowerCase().split("-")[0] === base,
  );
  return tag === undefined ? undefined : TELEGRAM_LOCALES[tag];
}

function lookupTelegramMessage(
  language: string,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const template =
    (findLocale(language) ?? TELEGRAM_LOCALES.en)?.messages?.[key] ??
    TELEGRAM_LOCALES.en?.messages?.[key] ??
    key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

const defaultTranslate: TranslateFn = (key, params) =>
  lookupTelegramMessage("en", key, params);

interface TelegramChannelSlot {
  readonly id: string;
  readonly name: string;
  readonly descriptionKey: string;
  readonly secretKey: string;
  readonly offsetKey: string;
  readonly legacyMigratedKey?: string;
  readonly forumTopicsStorageKey: string;
  readonly commandDomain: string;
  readonly inboundIdPrefix: string;
  readonly migrateLegacy: boolean;
  readonly isPrimary: boolean;
  readonly settingsKeys: {
    readonly directTrigger: "directTrigger" | "directTrigger2";
    readonly contextSize: "contextSize" | "contextSize2";
    readonly debounceSeconds: "debounceSeconds" | "debounceSeconds2";
    readonly minIntervalSeconds: "minIntervalSeconds" | "minIntervalSeconds2";
    readonly muted: "muted" | "muted2";
  };
}

const TELEGRAM_CHANNEL_SLOTS: readonly TelegramChannelSlot[] = [
  {
    id: TELEGRAM_CHANNEL_ID,
    name: "Telegram",
    descriptionKey: "channel.description.primary",
    secretKey: SECRET_BOT_TOKEN_KEY,
    offsetKey: STORAGE_OFFSET_KEY,
    legacyMigratedKey: STORAGE_LEGACY_MIGRATED_KEY,
    forumTopicsStorageKey: FORUM_TOPICS_STORAGE_KEY,
    commandDomain: TELEGRAM_CHANNEL_ID,
    inboundIdPrefix: "tg",
    migrateLegacy: true,
    isPrimary: true,
    settingsKeys: {
      directTrigger: "directTrigger",
      contextSize: "contextSize",
      debounceSeconds: "debounceSeconds",
      minIntervalSeconds: "minIntervalSeconds",
      muted: "muted",
    },
  },
  {
    id: TELEGRAM_SECOND_CHANNEL_ID,
    name: "Telegram 2",
    descriptionKey: "channel.description.secondary",
    secretKey: SECRET_BOT_TOKEN_SECOND_KEY,
    offsetKey: STORAGE_OFFSET_SECOND_KEY,
    forumTopicsStorageKey: FORUM_TOPICS_SECOND_STORAGE_KEY,
    commandDomain: TELEGRAM_SECOND_CHANNEL_ID,
    inboundIdPrefix: "tg2",
    migrateLegacy: false,
    isPrimary: false,
    settingsKeys: {
      directTrigger: "directTrigger2",
      contextSize: "contextSize2",
      debounceSeconds: "debounceSeconds2",
      minIntervalSeconds: "minIntervalSeconds2",
      muted: "muted2",
    },
  },
];

function extractBotId(token: string): number | undefined {
  const prefix = token.split(":")[0]?.trim() ?? "";
  if (!/^\d+$/.test(prefix)) return undefined;
  const id = Number(prefix);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function duplicateTokenMessage(
  t: TranslateFn,
  existingName: string,
  targetName: string,
): string {
  return t("error.duplicateToken", { existingName, targetName });
}

interface TelegramMessageEntity {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly user?: { readonly id: number };
}

function normalizeBotUsername(raw: string | undefined): string | undefined {
  const cleaned = raw?.trim().replace(/^@/, "");
  return cleaned ? cleaned : undefined;
}

const REPLY_TO_TEXT_MAX_CHARS = 1000;
const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_INBOUND_IMAGES = 4;
const DEFAULT_IMAGE_REF_TTL_MS = 15 * 60 * 1000;
const DEFAULT_IMAGE_REF_MAX_ENTRIES = 256;
const DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS = 15_000;
const DEFAULT_ALBUM_MERGE_WAIT_MS = 350;
const DEFAULT_ALBUM_MERGE_MAX_WAIT_MS = 1000;
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export type InboundImageOrigin = "message" | "reply";

export interface InboundImageRef {
  readonly ref: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly origin: InboundImageOrigin;
}

export interface LoadInboundImageOptions {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface LoadedInboundImage {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export interface TelegramInlineKeyboardButton {
  readonly text: string;
  readonly url?: string;
  readonly callback_data?: string;
}

export interface TelegramInlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly TelegramInlineKeyboardButton[])[];
}

export type TelegramOutboundMessage = ChannelOutboundMessage & {
  readonly replyMarkup?: TelegramInlineKeyboardMarkup;
};

export type TelegramChannelSendResult = ChannelSendResult & {
  readonly messageIds?: readonly string[];
};

export interface TelegramEditTextResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly retryAfterMs?: number;
}

export interface SendImagesOptions extends ChannelLaneOptions {
  readonly caption?: string;
  readonly replyTo?: string;
}

type TelegramInboundTextEvent = Extract<ChannelInboundEvent, { kind: "text" }> & {
  readonly threadId?: string;
  readonly addressed?: boolean;
  readonly directTrigger?: boolean;
  readonly recentContext?: readonly InboundContextEntry[];
  readonly messageIds?: readonly string[];
  readonly replyToMessageId?: string;
  readonly replyToText?: string;
  readonly replyToSenderIsSelf?: boolean;
  readonly images?: readonly InboundImageRef[];
  readonly droppedImageCount?: number;
};

/** The platform moved a group to a new chat id. */
interface TelegramPeerMigratedEvent {
  readonly kind: "peer-migrated";
  readonly channelId: string;
  readonly peerId: string;
  readonly newPeerId: string;
  readonly timestamp: number;
}

/** A bind code sent in a group; the optional capture is the addressed bot's username. */
const GROUP_BIND_COMMAND = /^\/(?:bind|start)(?:@([a-z0-9_]+))?\s+RC-[0-9A-F]{8}$/i;

type TelegramChannelProvider = ChannelProvider & {
  readonly caps: { readonly markdown: true };
  readonly groupBinding: {
    command(code: string): string | undefined;
    pendingChanged(pending?: { readonly expiresAt: number }): void;
  };
  send(message: TelegramOutboundMessage): Promise<TelegramChannelSendResult>;
  sendCard?(
    target: string,
    card: ChannelActionCard,
    options?: ChannelLaneOptions,
  ): Promise<TelegramChannelSendResult>;
  editText?(
    target: string,
    messageId: string,
    text: string,
    options?: { readonly format?: "plain" | "markdown" },
  ): Promise<TelegramEditTextResult>;
  sendImages?(
    target: string,
    images: readonly OutboundImageInput[],
    options?: SendImagesOptions,
  ): Promise<TelegramChannelSendResult>;
  loadInboundImage?(
    ref: string,
    options: LoadInboundImageOptions,
  ): Promise<LoadedInboundImage>;
};

interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_size?: number;
  readonly width: number;
  readonly height: number;
}

interface TelegramDocument {
  readonly file_id: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

interface TelegramMediaFields {
  readonly photo?: readonly TelegramPhotoSize[];
  readonly document?: TelegramDocument;
  readonly animation?: unknown;
  readonly sticker?: unknown;
  readonly video?: unknown;
  readonly video_note?: unknown;
  readonly voice?: unknown;
  readonly audio?: unknown;
}

interface ExtractedImage {
  readonly fileId: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

function normalizeMimeType(raw: string | undefined): string | undefined {
  const cleaned = raw?.split(";")[0]?.trim().toLowerCase();
  return cleaned ? cleaned : undefined;
}

/** Picks the largest photo size not exceeding 5 MiB (preferring pixel area, then file size). */
function selectPhotoSize(
  photos: readonly TelegramPhotoSize[],
): TelegramPhotoSize | undefined {
  let best: TelegramPhotoSize | undefined;
  let bestArea = -1;
  let bestSize = -1;
  for (const photo of photos) {
    if (typeof photo.file_id !== "string" || !photo.file_id.trim()) continue;
    const size = photo.file_size;
    if (
      size !== undefined &&
      (!Number.isFinite(size) || size < 0 || size > MAX_PHOTO_SIZE_BYTES)
    ) {
      continue;
    }
    const width = Number.isFinite(photo.width) && photo.width > 0 ? photo.width : 0;
    const height = Number.isFinite(photo.height) && photo.height > 0 ? photo.height : 0;
    const area = width * height;
    const rankSize = size ?? 0;
    if (area > bestArea || (area === bestArea && rankSize > bestSize)) {
      best = photo;
      bestArea = area;
      bestSize = rankSize;
    }
  }
  return best;
}

/**
 * Extracts a single supported image descriptor (`photo`, or `document` with JPEG/PNG/WebP MIME).
 * Explicitly ignores `animation` (even though Telegram also populates `document`), stickers,
 * videos, video notes, voice messages, audio, and other files.
 */
function extractMessageImage(msg: TelegramMediaFields): ExtractedImage | undefined {
  if (
    msg.animation != null ||
    msg.sticker != null ||
    msg.video != null ||
    msg.video_note != null ||
    msg.voice != null ||
    msg.audio != null
  ) {
    return undefined;
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const selected = selectPhotoSize(msg.photo);
    if (!selected) return undefined;
    return {
      fileId: selected.file_id,
      mimeType: "image/jpeg",
      ...(selected.file_size !== undefined ? { sizeBytes: selected.file_size } : {}),
    };
  }
  const doc = msg.document;
  if (doc && typeof doc.file_id === "string" && doc.file_id.trim()) {
    const mime = normalizeMimeType(doc.mime_type);
    if (!mime || !ALLOWED_IMAGE_MIME_TYPES.has(mime)) return undefined;
    const sizeBytes =
      typeof doc.file_size === "number" &&
      Number.isFinite(doc.file_size) &&
      doc.file_size >= 0
        ? doc.file_size
        : undefined;
    return {
      fileId: doc.file_id,
      mimeType: mime,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    };
  }
  return undefined;
}

/** Sniffs real image MIME type from magic bytes; returns `undefined` for unsupported/spoofed data. */
function detectImageMimeType(data: Uint8Array): string | undefined {
  if (
    data.byteLength >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    data.byteLength >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    data.byteLength >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

function sanitizeTelegramFilePath(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return undefined;
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return undefined;
  }
  return segments.map(encodeURIComponent).join("/");
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Trims quoted/replied text and caps it to 1000 Unicode code points without splitting surrogate pairs. */
function truncateReplyToText(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return undefined;
  const chars = Array.from(trimmed);
  return chars.length > REPLY_TO_TEXT_MAX_CHARS
    ? chars.slice(0, REPLY_TO_TEXT_MAX_CHARS).join("")
    : trimmed;
}

/**
 * Finds this bot's complete `@username` as plain text, for messages delivered without a mention
 * entity. Longer usernames, emails, paths and text already covered by an entity never match.
 */
function hasPlainTextMention(
  rawText: string,
  entities: readonly TelegramMessageEntity[],
  handle: string,
): boolean {
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_.%+\\-/@])@${escaped}(?![A-Za-z0-9_@]|[.\\-][A-Za-z0-9])`,
    "gi",
  );
  for (const match of rawText.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!entities.some((e) => e.offset < end && e.offset + e.length > start)) return true;
  }
  return false;
}

/**
 * Checks whether a Telegram message/caption explicitly mentions this bot.
 * Uses exact case-insensitive `@username` matching on `mention` entities (never substring),
 * exact numeric id matching on `text_mention` entities, and the complete username in plain text
 * where no entity covers it.
 */
export function isBotMentionedInEntities(
  rawText: string,
  entities: readonly TelegramMessageEntity[] | undefined,
  botId: number | undefined,
  botUsername: string | undefined,
): boolean {
  const targetHandle = normalizeBotUsername(botUsername);
  const expected = targetHandle ? `@${targetHandle.toLowerCase()}` : undefined;
  for (const entity of entities ?? []) {
    if (entity.type === "text_mention") {
      if (botId !== undefined && entity.user?.id === botId) return true;
      continue;
    }
    if (entity.type === "mention" && expected) {
      if (
        entity.offset < 0 ||
        entity.length <= 0 ||
        entity.offset + entity.length > rawText.length
      ) {
        continue;
      }
      if (
        rawText.slice(entity.offset, entity.offset + entity.length).toLowerCase() ===
        expected
      ) {
        return true;
      }
    }
  }
  return targetHandle ? hasPlainTextMention(rawText, entities ?? [], targetHandle) : false;
}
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
      .describe("Delay in seconds before reconnecting after long polling drops (1-300)."),
    apiBaseUrl: z
      .string()
      .default(DEFAULT_TELEGRAM_API_URL)
      .describe("Telegram Bot API base URL (supports a self-hosted reverse proxy)."),
    enableSecondBot: z
      .boolean()
      .default(false)
      .describe(
        "Enable a second independent Telegram Bot channel (telegram-2), for example to separate group chat from private chat. Automatically treated as enabled when a second token is already saved; turning it off hides the channel and stops polling while keeping the token and binding.",
      ),
    directTrigger: z
      .boolean()
      .default(false)
      .describe("Trigger Telegram on group messages without an @mention (off by default). Normal group messages carry directTrigger: true while addressed keeps its real value."),
    contextSize: z
      .number()
      .int()
      .min(0)
      .max(MAX_CONTEXT_SIZE)
      .default(0)
      .describe("Number of recent undelivered group messages attached on trigger (0-50, default 0, memory only). Content is untrusted and used as context only."),
    debounceSeconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_DEBOUNCE_SECONDS)
      .default(0)
      .describe("Quiet-period seconds to batch messages from the same group, topic, and sender (0 disables; commands, buttons, and direct replies to the bot bypass it)."),
    minIntervalSeconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_MIN_INTERVAL_SECONDS)
      .default(0)
      .describe("Minimum trigger interval in seconds per group or topic (0 disables; commands, buttons, and direct replies to the bot bypass it)."),
    muted: z
      .boolean()
      .default(false)
      .describe("Mute Telegram (off by default). Stops delivering messages, commands, and buttons, stops recording context, clears buffers, and blocks proactive sends; dropped messages are not replayed when unmuted."),
    directTrigger2: z
      .boolean()
      .default(false)
      .describe("Trigger Telegram 2 on group messages without an @mention (off by default)."),
    contextSize2: z
      .number()
      .int()
      .min(0)
      .max(MAX_CONTEXT_SIZE)
      .default(0)
      .describe("Number of recent undelivered group messages attached on trigger for Telegram 2 (0-50, default 0, memory only)."),
    debounceSeconds2: z
      .number()
      .int()
      .min(0)
      .max(MAX_DEBOUNCE_SECONDS)
      .default(0)
      .describe("Quiet-period seconds to batch messages for Telegram 2 (0 disables)."),
    minIntervalSeconds2: z
      .number()
      .int()
      .min(0)
      .max(MAX_MIN_INTERVAL_SECONDS)
      .default(0)
      .describe("Minimum trigger interval in seconds per group or topic for Telegram 2 (0 disables)."),
    muted2: z
      .boolean()
      .default(false)
      .describe("Mute Telegram 2 (off by default)."),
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
  /** Override opaque inbound image ref TTL in ms (defaults to 15 minutes). */
  readonly imageRefTtlMs?: number;
  /** Override max cached inbound image refs per bot runtime (defaults to 256). */
  readonly imageRefMaxEntries?: number;
  /** Override image download timeout in ms (defaults to 15 seconds). */
  readonly imageDownloadTimeoutMs?: number;
  /** Override album (`media_group_id`) debounce wait in ms (defaults to 350 ms). */
  readonly albumMergeWaitMs?: number;
  /** Override album hard max wait from the first item in ms (defaults to 1000 ms). */
  readonly albumMergeMaxWaitMs?: number;
  /** Override max batch wait cap in ms when debounce/minInterval is enabled (defaults to 30_000 ms). */
  readonly batchMaxWaitMs?: number;
  /** Override max combined text length in a debounced batch (defaults to 8000 UTF-16 code units). */
  readonly batchMaxTextChars?: number;
  /** Override max total code points across `recentContext` entries (defaults to 4000). */
  readonly contextMaxTotalChars?: number;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "") || DEFAULT_TELEGRAM_API_URL;
}

function sanitizeTelegramError(
  err: unknown,
  token: string,
  extraSecret?: string,
): string {
  const raw =
    err instanceof GrammyError
      ? err.description
      : err instanceof HttpError
        ? String(err.error ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
  let cleaned = raw;
  if (extraSecret) {
    cleaned = cleaned.replaceAll(extraSecret, "<REDACTED_URL>");
  }
  cleaned = cleaned
    .replace(/https?:\/\/[^\s"'<>]*\/file\/bot[^\s"'<>]*/gi, "<REDACTED_URL>")
    .replace(/\/file\/bot[^/\s?#]+\/[^\s?#]*/gi, "/file/bot<REDACTED>/<REDACTED>")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<REDACTED>");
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
export function renderCardToTelegramHtml(
  card: ChannelActionCard,
  t: TranslateFn = defaultTranslate,
): string {
  const bodyLines = [card.title.trim()];
  if (card.body.trim()) {
    bodyLines.push("", card.body.trim());
  }
  if (card.actions.length === 0) {
    bodyLines.push("", t("card.handleInMira"));
  }
  return renderOutboundTextToTelegramHtml(bodyLines.join("\n"));
}

function buildTelegramCardKeyboard(
  card: ChannelActionCard,
  t: TranslateFn = defaultTranslate,
): InlineKeyboard {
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
    keyboard.url(t("card.openInApp"), card.deepLink);
  }
  return keyboard;
}

export function createTelegramPlugin(
  options: TelegramPluginOptions = {},
): PluginManifest<typeof telegramSettingsSchema> {
  const fetchFn = options.fetchImpl ?? fetch;

  return definePlugin({
    id: TELEGRAM_CHANNEL_ID,
    name: en.name,
    description: en.description,
    version: "0.3.0",
    author: "Mira",
    builtin: false,
    essential: false,
    api: "^1.1",
    requires: ["app"],
    extensionPoints: [
      CHANNEL_CONTRIBUTION_POINT,
      UI_PAGE_CONTRIBUTION_POINT,
      COMMAND_CONTRIBUTION_POINT,
    ],
    readme: pluginReadme,
    locales: TELEGRAM_LOCALES,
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

      let disposed = false;

      interface ChannelRuntime {
        readonly slot: TelegramChannelSlot;
        readonly waitReady: () => Promise<void>;
        readonly getToken: () => string;
        readonly peekKeychainToken: () => Promise<string>;
        readonly getKnownBotId: () => number | undefined;
        readonly isActive: () => boolean;
        readonly getStatus: () => ChannelStatus;
        readonly testConnection: () => Promise<{
          readonly ok: boolean;
          readonly account?: string;
          readonly message: string;
        }>;
        readonly pollUpdates: (waitSeconds?: number) => Promise<{
          readonly ok: boolean;
          readonly received: number;
          readonly message: string;
        }>;
        readonly onConfigChange: (nextConfig: TelegramSettings) => void;
        readonly dispose: () => void;
      }

      const runtimes: ChannelRuntime[] = [];

      const findDuplicateSlotSync = (
        selfSlotId: string,
        rawToken: string,
        meId?: number,
      ): TelegramChannelSlot | undefined => {
        const candidateBotId = meId ?? extractBotId(rawToken);
        for (const other of runtimes) {
          if (other.slot.id === selfSlotId) continue;
          const otherToken = other.getToken();
          if (!otherToken) continue;
          if (otherToken === rawToken) return other.slot;
          const otherBotId = other.getKnownBotId() ?? extractBotId(otherToken);
          if (
            candidateBotId !== undefined &&
            otherBotId !== undefined &&
            candidateBotId === otherBotId
          ) {
            return other.slot;
          }
        }
        return undefined;
      };

      const findDuplicateSlot = async (
        selfSlotId: string,
        rawToken: string,
        meId?: number,
      ): Promise<TelegramChannelSlot | undefined> => {
        const candidateBotId = meId ?? extractBotId(rawToken);
        for (const other of runtimes) {
          if (other.slot.id === selfSlotId) continue;
          const otherToken = other.getToken() || (await other.peekKeychainToken());
          if (!otherToken) continue;
          if (otherToken === rawToken) return other.slot;
          const otherBotId = other.getKnownBotId() ?? extractBotId(otherToken);
          if (
            candidateBotId !== undefined &&
            otherBotId !== undefined &&
            candidateBotId === otherBotId
          ) {
            return other.slot;
          }
        }
        return undefined;
      };

      const registerChannelRuntime = (slot: TelegramChannelSlot): ChannelRuntime => {
        // Recent card presses for idempotent re-press handling (key: `<chat_id>:<message_id>`, any
        // button on the same card counts as the same press). Process-local; cleared on restart.
        const recentCardPresses = new Map<string, number>();
        const inboundSubscribers = new Set<
          (event: ChannelInboundEvent) => void | Promise<void>
        >();
        const imageRefTtlMs = options.imageRefTtlMs ?? DEFAULT_IMAGE_REF_TTL_MS;
        const imageRefMaxEntries = Math.max(
          1,
          options.imageRefMaxEntries ?? DEFAULT_IMAGE_REF_MAX_ENTRIES,
        );
        const imageDownloadTimeoutMs =
          options.imageDownloadTimeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS;
        const albumMergeWaitMs =
          options.albumMergeWaitMs ?? DEFAULT_ALBUM_MERGE_WAIT_MS;
        const albumMergeMaxWaitMs =
          options.albumMergeMaxWaitMs ?? DEFAULT_ALBUM_MERGE_MAX_WAIT_MS;
        const batchMaxWaitMs = Math.max(
          0,
          options.batchMaxWaitMs ?? DEFAULT_MAX_BATCH_WAIT_MS,
        );
        const batchMaxTextChars = Math.max(
          1,
          options.batchMaxTextChars ?? DEFAULT_MAX_BATCH_TEXT_CHARS,
        );
        const contextMaxTotalChars = Math.max(
          1,
          options.contextMaxTotalChars ?? MAX_CONTEXT_TOTAL_CHARS,
        );

        let latestConfig: TelegramSettings = ctx.config;
        const readSlotSettings = (cfg: TelegramSettings = latestConfig) => {
          const record = cfg as Record<string, unknown>;
          return {
            directTrigger: Boolean(record[slot.settingsKeys.directTrigger]),
            contextSize: clampInt(
              record[slot.settingsKeys.contextSize],
              0,
              MAX_CONTEXT_SIZE,
              0,
            ),
            debounceSeconds: clampInt(
              record[slot.settingsKeys.debounceSeconds],
              0,
              MAX_DEBOUNCE_SECONDS,
              0,
            ),
            minIntervalSeconds: clampInt(
              record[slot.settingsKeys.minIntervalSeconds],
              0,
              MAX_MIN_INTERVAL_SECONDS,
              0,
            ),
            muted: Boolean(record[slot.settingsKeys.muted]),
          };
        };
        const isMuted = (): boolean => readSlotSettings().muted;

        // Per-bot in-memory group context ring buffers keyed by `<chatId>:<topicKey>`.
        const recentContextByTopic = new Map<string, InboundContextEntry[]>();
        const clearRecentContext = () => {
          recentContextByTopic.clear();
        };
        const recordRecentContext = (
          topicMapKey: string,
          entry: InboundContextEntry | undefined,
          contextSize: number,
        ) => {
          if (!entry || contextSize <= 0) return;
          const prev = recentContextByTopic.get(topicMapKey) ?? [];
          recentContextByTopic.set(
            topicMapKey,
            trimRecentContext([...prev, entry], contextSize, contextMaxTotalChars),
          );
        };
        const consumeRecentContext = (
          topicMapKey: string,
          contextSize: number,
        ): InboundContextEntry[] => {
          if (contextSize <= 0) {
            recentContextByTopic.delete(topicMapKey);
            return [];
          }
          const prev = recentContextByTopic.get(topicMapKey);
          if (!prev || prev.length === 0) return [];
          recentContextByTopic.delete(topicMapKey);
          return trimRecentContext(prev, contextSize, contextMaxTotalChars);
        };

        // Per-bot cancellable retry timers (e.g. editText 429 retry_after).
        const retryTimers = new Set<ReturnType<typeof setTimeout>>();
        const clearRetryTimers = () => {
          for (const t of retryTimers) clearTimeout(t);
          retryTimers.clear();
        };
        const waitMsCancellable = (ms: number): Promise<void> =>
          new Promise((resolve) => {
            const timer = setTimeout(() => {
              retryTimers.delete(timer);
              resolve();
            }, Math.max(0, ms));
            retryTimers.add(timer);
          });

        // Per-bot opaque inbound image ref cache (never shared across bot runtimes).
        const imageRefs = new Map<
          string,
          { readonly fileId: string; readonly expiresAt: number }
        >();
        const pruneExpiredImageRefs = (now = Date.now()) => {
          for (const [k, v] of imageRefs) {
            if (v.expiresAt <= now) imageRefs.delete(k);
          }
        };
        const issueImageRef = (fileId: string): string => {
          const now = Date.now();
          pruneExpiredImageRefs(now);
          while (imageRefs.size >= imageRefMaxEntries) {
            const oldest = imageRefs.keys().next().value;
            if (oldest === undefined) break;
            imageRefs.delete(oldest);
          }
          let ref = `img_${randomBytes(18).toString("base64url")}`;
          while (imageRefs.has(ref)) {
            ref = `img_${randomBytes(18).toString("base64url")}`;
          }
          imageRefs.set(ref, { fileId, expiresAt: now + imageRefTtlMs });
          return ref;
        };
        const resolveImageRef = (
          ref: string,
        ): { readonly fileId: string; readonly expiresAt: number } | undefined => {
          if (typeof ref !== "string" || !ref.trim()) return undefined;
          const entry = imageRefs.get(ref);
          if (!entry) return undefined;
          if (entry.expiresAt <= Date.now()) {
            imageRefs.delete(ref);
            return undefined;
          }
          return entry;
        };

        interface PendingInboundItem {
          readonly updateId: number;
          readonly messageId: number;
          readonly chatId: string;
          readonly topicKey: string;
          readonly isGroup: boolean;
          readonly senderId?: string;
          readonly senderKey?: string;
          readonly senderName: string;
          readonly senderIsBot: boolean;
          readonly autoForward: boolean;
          readonly channelIdentity: boolean;
          readonly contextSenderName: string;
          readonly text: string;
          readonly isCommand: boolean;
          readonly messageImage?: ExtractedImage;
          readonly effectiveReplyTo?: {
            readonly message_id?: number;
            readonly text?: string;
            readonly caption?: string;
            readonly from?: { readonly id: number };
          } & TelegramMediaFields;
          readonly externalReply: boolean;
          readonly quoteText?: string;
          readonly ownBotId?: number;
          readonly forwarded: boolean;
          readonly quoted: boolean;
          readonly addressed: boolean;
          readonly lane?: ChannelLane;
          readonly threadId?: string;
          readonly timestamp: number;
        }
        interface PendingAlbum {
          readonly deadlineAt: number;
          timer: ReturnType<typeof setTimeout> | undefined;
          readonly items: PendingInboundItem[];
        }
        interface PreparedInboundDelivery {
          readonly updateId: number;
          readonly messageId: string;
          readonly chatId: string;
          readonly topicMapKey: string;
          readonly isGroup: boolean;
          readonly senderId?: string;
          readonly senderKey?: string;
          readonly senderName: string;
          readonly senderIsBot: boolean;
          readonly text: string;
          readonly isCommand: boolean;
          readonly lane?: ChannelLane;
          readonly threadId?: string;
          readonly forwarded: boolean;
          readonly quoted: boolean;
          readonly replyToMessageId?: string;
          readonly replyToText?: string;
          readonly replyToSenderIsSelf: boolean;
          readonly images?: readonly InboundImageRef[];
          readonly droppedImageCount: number;
          readonly addressed: boolean;
          readonly directTrigger: boolean;
          readonly recentContext?: readonly InboundContextEntry[];
          readonly timestamp: number;
        }
        interface PendingBatch {
          readonly topicMapKey: string;
          readonly items: PreparedInboundDelivery[];
          readonly firstAt: number;
          lastAt: number;
          textLength: number;
          timer: ReturnType<typeof setTimeout> | undefined;
        }
        // Isolated per bot runtime; keyed by `<chatId>::<senderKey|senderId>::<media_group_id>`.
        const pendingAlbums = new Map<string, PendingAlbum>();
        const clearPendingAlbums = () => {
          for (const album of pendingAlbums.values()) {
            if (album.timer !== undefined) clearTimeout(album.timer);
          }
          pendingAlbums.clear();
        };
        // Isolated per bot runtime; keyed by `<chatId>:<topicKey>::<senderIdentity>`.
        const pendingBatches = new Map<string, PendingBatch>();
        const lastDeliveredAtByTopic = new Map<string, number>();
        const clearPendingBatches = () => {
          for (const batch of pendingBatches.values()) {
            if (batch.timer !== undefined) clearTimeout(batch.timer);
          }
          pendingBatches.clear();
          lastDeliveredAtByTopic.clear();
        };
        const clearAllTransientBuffers = () => {
          clearPendingAlbums();
          clearPendingBatches();
          clearRecentContext();
        };

        const emitPreparedInbound = (
          items: readonly PreparedInboundDelivery[],
        ) => {
          if (disposed || !slotRegistered || isMuted() || items.length === 0) {
            return;
          }
          const last = items[items.length - 1]!;
          const mergedText =
            items.length === 1
              ? last.text
              : items
                  .map((i) => i.text)
                  .filter((t) => t.length > 0)
                  .join("\n\n");
          const addressed = items.some((i) => i.addressed);
          const directTrigger =
            !addressed &&
            items.every((i) => i.directTrigger === true);
          const forwarded = items.some((i) => i.forwarded);
          const quoted = items.some((i) => i.quoted);
          const replySource = [...items]
            .reverse()
            .find((i) => i.replyToMessageId !== undefined || i.replyToText !== undefined);
          const replyToSenderIsSelf = items.some((i) => i.replyToSenderIsSelf);

          const allImages: InboundImageRef[] = [];
          let droppedImageCount = 0;
          for (const item of items) {
            if (item.images) allImages.push(...item.images);
            droppedImageCount += item.droppedImageCount;
          }
          const keptImages = allImages.slice(0, MAX_INBOUND_IMAGES);
          droppedImageCount += allImages.length - keptImages.length;

          const settings = readSlotSettings();
          const mergedContext =
            settings.contextSize > 0
              ? mergeRecentContexts(
                  items.map((i) => i.recentContext),
                  settings.contextSize,
                  contextMaxTotalChars,
                )
              : [];
          const messageIds =
            items.length > 1 ? items.map((i) => i.messageId) : undefined;
          const numericMessageId = Number(last.messageId);

          app.channels.emitInbound({
            id: `${slot.inboundIdPrefix}_${last.updateId}_${last.messageId}`,
            channelId: slot.id,
            target: last.chatId,
            ...(last.senderId ? { senderId: last.senderId } : {}),
            senderName: last.senderName,
            text: mergedText,
            timestamp: last.timestamp,
            metadata: {
              updateId: last.updateId,
              messageId: Number.isFinite(numericMessageId)
                ? numericMessageId
                : last.messageId,
              ...(messageIds ? { messageIds } : {}),
              ...(keptImages.length > 0 ? { imageCount: keptImages.length } : {}),
              ...(droppedImageCount > 0 ? { droppedImageCount } : {}),
            },
          });

          // Typed via intersection so new fields stay compatible both before and after Core adds them.
          const inboundEvent: TelegramInboundTextEvent = {
            kind: "text" as const,
            channelId: slot.id,
            peerId: last.chatId,
            ...(last.senderId ? { senderId: last.senderId } : {}),
            senderName: last.senderName,
            text: mergedText,
            messageId: last.messageId,
            ...(messageIds ? { messageIds } : {}),
            ...(last.senderKey ? { senderKey: last.senderKey } : {}),
            chatType: last.isGroup ? ("group" as const) : ("private" as const),
            ...(last.lane ? { lane: last.lane } : {}),
            ...(last.threadId ? { threadId: last.threadId } : {}),
            ...(forwarded ? { forwarded: true } : {}),
            ...(quoted ? { quoted: true } : {}),
            ...(replySource?.replyToMessageId !== undefined
              ? { replyToMessageId: replySource.replyToMessageId }
              : {}),
            ...(replySource?.replyToText !== undefined
              ? { replyToText: replySource.replyToText }
              : {}),
            ...(replyToSenderIsSelf ? { replyToSenderIsSelf: true } : {}),
            ...(keptImages.length > 0 ? { images: keptImages } : {}),
            ...(droppedImageCount > 0 ? { droppedImageCount } : {}),
            ...(last.senderIsBot ? { senderIsBot: true } : {}),
            ...(directTrigger ? { directTrigger: true } : {}),
            ...(mergedContext.length > 0 ? { recentContext: mergedContext } : {}),
            addressed,
            timestamp: last.timestamp,
          };
          void emitInboundEvent(inboundEvent);
        };

        const flushPendingBatch = (batchKey: string) => {
          const batch = pendingBatches.get(batchKey);
          if (!batch) return;
          if (batch.timer !== undefined) {
            clearTimeout(batch.timer);
            batch.timer = undefined;
          }
          pendingBatches.delete(batchKey);
          if (disposed || !slotRegistered || isMuted()) return;
          lastDeliveredAtByTopic.set(batch.topicMapKey, Date.now());
          emitPreparedInbound(batch.items);
        };

        const computeBatchWaitMs = (
          batch: PendingBatch,
          now: number,
          settings: ReturnType<typeof readSlotSettings>,
        ): number => {
          const debounceMs = settings.debounceSeconds * 1000;
          const minIntervalMs = settings.minIntervalSeconds * 1000;
          if (debounceMs === 0 && minIntervalMs === 0) return 0;
          const maxWaitCap = Math.max(batchMaxWaitMs, minIntervalMs);
          const maxRemaining = Math.max(0, maxWaitCap - (now - batch.firstAt));
          if (maxRemaining === 0) return 0;
          const quietWait =
            debounceMs > 0 ? Math.max(0, debounceMs - (now - batch.lastAt)) : 0;
          const lastDeliveredAt = lastDeliveredAtByTopic.get(batch.topicMapKey);
          const intervalWait =
            minIntervalMs > 0 && lastDeliveredAt !== undefined
              ? Math.max(0, minIntervalMs - (now - lastDeliveredAt))
              : 0;
          return Math.min(Math.max(quietWait, intervalWait), maxRemaining);
        };

        const schedulePendingBatch = (batchKey: string, waitMs: number) => {
          const batch = pendingBatches.get(batchKey);
          if (!batch) return;
          if (batch.timer !== undefined) {
            clearTimeout(batch.timer);
            batch.timer = undefined;
          }
          batch.timer = setTimeout(() => {
            const current = pendingBatches.get(batchKey);
            if (!current) return;
            current.timer = undefined;
            if (disposed || !slotRegistered || isMuted()) {
              pendingBatches.delete(batchKey);
              return;
            }
            const remaining = computeBatchWaitMs(
              current,
              Date.now(),
              readSlotSettings(),
            );
            if (remaining > 0) {
              schedulePendingBatch(batchKey, remaining);
              return;
            }
            flushPendingBatch(batchKey);
          }, waitMs);
        };

        const flushAllPendingBatches = () => {
          for (const key of [...pendingBatches.keys()]) {
            flushPendingBatch(key);
          }
        };

        const finalizeInboundBatch = (rawItems: readonly PendingInboundItem[]) => {
          if (disposed || !slotRegistered || isMuted() || rawItems.length === 0) {
            return;
          }
          const settings = readSlotSettings();
          const sorted = rawItems
            .slice()
            .sort((a, b) => a.messageId - b.messageId || a.updateId - b.updateId);
          const primary = sorted.find((i) => i.text.length > 0) ?? sorted[0]!;
          const topicMapKey = `${primary.chatId}:${primary.topicKey}`;
          const isAutoForward = sorted.some((i) => i.autoForward);
          // Channel auto-forwarded posts never trigger the bot; record in context when enabled.
          if (primary.isGroup && isAutoForward) {
            if (settings.contextSize > 0 && !primary.isCommand) {
              recordRecentContext(
                topicMapKey,
                buildContextEntry({
                  messageId: primary.messageId,
                  senderName: primary.contextSenderName,
                  text: primary.text,
                  hasImage: sorted.some((i) => i.messageImage !== undefined),
                  timestamp: primary.timestamp,
                }),
                settings.contextSize,
              );
            }
            return;
          }

          const addressed = primary.isGroup
            ? sorted.some((i) => i.addressed)
            : true;
          const forwarded = sorted.some((i) => i.forwarded);
          const isChannelIdentity = sorted.some((i) => i.channelIdentity);
          const anyBot = sorted.some((i) => i.senderIsBot);
          const directTrigger =
            primary.isGroup &&
            !addressed &&
            settings.directTrigger &&
            !forwarded &&
            !anyBot &&
            !isAutoForward &&
            !isChannelIdentity;

          // Captionless images in groups that neither address nor direct-trigger the bot
          // are not emitted (keeping default behavior unchanged); record placeholder in context.
          if (!primary.text && !addressed && !directTrigger) {
            if (primary.isGroup && settings.contextSize > 0 && !primary.isCommand) {
              recordRecentContext(
                topicMapKey,
                buildContextEntry({
                  messageId: primary.messageId,
                  senderName: primary.contextSenderName,
                  text: "",
                  hasImage: sorted.some((i) => i.messageImage !== undefined),
                  timestamp: primary.timestamp,
                }),
                settings.contextSize,
              );
            }
            return;
          }

          const replySource =
            primary.effectiveReplyTo !== undefined || primary.externalReply
              ? primary
              : sorted.find(
                  (i) => i.effectiveReplyTo !== undefined || i.externalReply,
                );
          const effectiveReplyTo = replySource?.effectiveReplyTo;
          const replyToMessageId =
            effectiveReplyTo?.message_id !== undefined &&
            Number.isFinite(effectiveReplyTo.message_id)
              ? String(effectiveReplyTo.message_id)
              : undefined;
          const rawReplyToText =
            replySource &&
            (effectiveReplyTo !== undefined || replySource.externalReply)
              ? replySource.quoteText?.trim() ||
                effectiveReplyTo?.text?.trim() ||
                effectiveReplyTo?.caption?.trim()
              : undefined;
          const replyToText = truncateReplyToText(rawReplyToText);
          const ownBotId = replySource?.ownBotId ?? primary.ownBotId;
          const replyToSenderIsSelf =
            effectiveReplyTo !== undefined &&
            ownBotId !== undefined &&
            effectiveReplyTo.from?.id === ownBotId;
          const quoted = sorted.some((i) => i.quoted);
          const lane =
            primary.lane ?? sorted.find((i) => i.lane !== undefined)?.lane;

          const imageCandidates: Array<{
            readonly image: ExtractedImage;
            readonly origin: InboundImageOrigin;
          }> = [];
          for (const item of sorted) {
            if (item.messageImage) {
              imageCandidates.push({ image: item.messageImage, origin: "message" });
            }
          }
          if (effectiveReplyTo) {
            const replyImage = extractMessageImage(effectiveReplyTo);
            if (replyImage) {
              imageCandidates.push({ image: replyImage, origin: "reply" });
            }
          }
          const keptCandidates = imageCandidates.slice(0, MAX_INBOUND_IMAGES);
          const droppedImageCount = imageCandidates.length - keptCandidates.length;
          const images: InboundImageRef[] | undefined =
            keptCandidates.length > 0
              ? keptCandidates.map(({ image, origin }) => ({
                  ref: issueImageRef(image.fileId),
                  ...(image.mimeType ? { mimeType: image.mimeType } : {}),
                  ...(image.sizeBytes !== undefined
                    ? { sizeBytes: image.sizeBytes }
                    : {}),
                  origin,
                }))
              : undefined;

          const isTriggeredGroup =
            primary.isGroup &&
            !primary.isCommand &&
            (addressed || directTrigger);
          let recentContext: InboundContextEntry[] | undefined;
          if (primary.isGroup && settings.contextSize > 0 && !primary.isCommand) {
            if (isTriggeredGroup) {
              const taken = consumeRecentContext(topicMapKey, settings.contextSize);
              if (taken.length > 0) recentContext = taken;
            } else {
              // Non-triggered group messages are forwarded with addressed:false for compatibility
              // and recorded as untrusted context for the next trigger.
              recordRecentContext(
                topicMapKey,
                buildContextEntry({
                  messageId: primary.messageId,
                  senderName: primary.contextSenderName,
                  text: primary.text,
                  hasImage: sorted.some((i) => i.messageImage !== undefined),
                  timestamp: primary.timestamp,
                }),
                settings.contextSize,
              );
            }
          }

          const prepared: PreparedInboundDelivery = {
            updateId: primary.updateId,
            messageId: String(primary.messageId),
            chatId: primary.chatId,
            topicMapKey,
            isGroup: primary.isGroup,
            ...(primary.senderId ? { senderId: primary.senderId } : {}),
            ...(primary.senderKey ? { senderKey: primary.senderKey } : {}),
            senderName: primary.senderName,
            senderIsBot: primary.senderIsBot,
            text: primary.text,
            isCommand: primary.isCommand,
            ...(lane ? { lane } : {}),
            ...(primary.threadId ? { threadId: primary.threadId } : {}),
            forwarded,
            quoted,
            ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
            ...(replyToText !== undefined ? { replyToText } : {}),
            replyToSenderIsSelf,
            ...(images ? { images } : {}),
            droppedImageCount,
            addressed,
            directTrigger,
            ...(recentContext ? { recentContext } : {}),
            timestamp: primary.timestamp,
          };

          // Commands, direct replies to the bot, and non-triggered chatter never batch or delay.
          const bypassBatch =
            prepared.isCommand ||
            prepared.replyToSenderIsSelf ||
            (prepared.isGroup && !prepared.addressed && !prepared.directTrigger) ||
            (settings.debounceSeconds === 0 && settings.minIntervalSeconds === 0);
          if (bypassBatch) {
            emitPreparedInbound([prepared]);
            return;
          }

          // Never merge across senders: unknown senders fall back to per-message unique key.
          const senderIdentity =
            prepared.senderKey ?? `unknown:${prepared.messageId}`;
          const batchKey = `${prepared.topicMapKey}::${senderIdentity}`;
          const now = Date.now();
          let batch = pendingBatches.get(batchKey);
          if (batch) {
            const addedLen =
              batch.textLength > 0 && prepared.text.length > 0
                ? 2 + prepared.text.length
                : prepared.text.length;
            if (batch.textLength + addedLen > batchMaxTextChars) {
              flushPendingBatch(batchKey);
              batch = undefined;
            }
          }
          if (!batch) {
            batch = {
              topicMapKey: prepared.topicMapKey,
              items: [],
              firstAt: now,
              lastAt: now,
              textLength: 0,
              timer: undefined,
            };
            pendingBatches.set(batchKey, batch);
          }
          const sepLen =
            batch.textLength > 0 && prepared.text.length > 0 ? 2 : 0;
          batch.items.push(prepared);
          batch.textLength += sepLen + prepared.text.length;
          batch.lastAt = now;

          const waitMs = computeBatchWaitMs(batch, now, settings);
          if (waitMs === 0) {
            flushPendingBatch(batchKey);
            return;
          }
          schedulePendingBatch(batchKey, waitMs);
        };

        const enqueueAlbumItem = (
          mediaGroupId: string,
          item: PendingInboundItem,
        ) => {
          const senderPart = item.senderKey ?? item.senderId ?? "unknown";
          const key = `${item.chatId}::${senderPart}::${mediaGroupId}`;
          const now = Date.now();
          let album = pendingAlbums.get(key);
          if (!album) {
            album = {
              deadlineAt: now + Math.max(0, albumMergeMaxWaitMs),
              timer: undefined,
              items: [],
            };
            pendingAlbums.set(key, album);
          }
          album.items.push(item);
          if (album.timer !== undefined) {
            clearTimeout(album.timer);
            album.timer = undefined;
          }
          const remaining = Math.max(0, album.deadlineAt - now);
          const delay = Math.min(Math.max(0, albumMergeWaitMs), remaining);
          const flush = () => {
            const current = pendingAlbums.get(key);
            if (!current) return;
            pendingAlbums.delete(key);
            if (current.timer !== undefined) clearTimeout(current.timer);
            finalizeInboundBatch(current.items);
          };
          if (remaining === 0) {
            flush();
            return;
          }
          album.timer = setTimeout(flush, delay);
        };

        let cachedSecretToken = "";
        let pollLoopAbort: AbortController | null = null;
        let activeBotKey = "";
        let activeBot: Bot | null = null;
        let configuredBotKey = "";
        let knownBotId: number | undefined;
        let knownBotUsername: string | undefined;
        /** When the current bot connection was created; older updates are backlog. */
        let connectedAt = 0;
        /** Expiry of the bind code Core is waiting for, 0 when there is none. */
        let pendingBindExpiresAt = 0;
        /** New chat id → old chat id for migrations in the batch being processed. */
        let batchMigrations: ReadonlyMap<string, string> = new Map();
        let slotRegistered = false;
        let contributionUnsubs: Array<() => void> = [];
        let prevEnableSecondBot = Boolean(ctx.config.enableSecondBot);
        let secondBotExplicitlyDisabled = false;
        let secondBotToggleTouched = false;

        const resetActiveBot = () => {
          activeBot = null;
          activeBotKey = "";
          configuredBotKey = "";
          knownBotId = undefined;
          knownBotUsername = undefined;
        };

        const recordBotInfo = (info: {
          readonly id: number;
          readonly username?: string;
          readonly first_name?: string;
        }): string => {
          knownBotId = info.id;
          knownBotUsername = normalizeBotUsername(info.username);
          return knownBotUsername
            ? `@${knownBotUsername}`
            : (info.first_name ?? String(info.id));
        };

        const currentBotUsername = (): string | undefined =>
          knownBotUsername ??
          (activeBot?.isInited()
            ? normalizeBotUsername(activeBot.botInfo.username)
            : undefined);

        const resolveBinding = async (): Promise<{
          readonly peerId: string;
          readonly ownerSenderKeys: readonly string[];
          readonly chatType?: "private" | "group";
          /** The stored binding could not be read, so an empty `peerId` proves nothing. */
          readonly unreadable?: boolean;
        }> => {
          if (!storeService) return { peerId: "", ownerSenderKeys: [] };
          try {
            const bindings = await storeService.kv.get<
              Record<
                string,
                {
                  readonly peerId?: string;
                  readonly ownerSenderKeys?: unknown;
                  readonly chatType?: unknown;
                }
              >
            >(REMOTE_CONTROL_BINDINGS_KV_KEY);
            const rec = bindings?.[slot.id];
            return {
              peerId: typeof rec?.peerId === "string" ? rec.peerId.trim() : "",
              ownerSenderKeys: Array.isArray(rec?.ownerSenderKeys)
                ? rec.ownerSenderKeys.filter((k): k is string => typeof k === "string")
                : [],
              ...(rec?.chatType === "group" || rec?.chatType === "private"
                ? { chatType: rec.chatType }
                : {}),
            };
          } catch {
            return { peerId: "", ownerSenderKeys: [], unreadable: true };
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
            if (
              cmdDefault.status === "fulfilled" &&
              cmdZh.status === "fulfilled" &&
              cmdEn.status === "fulfilled" &&
              activeBotKey === botKey
            ) {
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
            return (await app.secrets.get(slot.secretKey))?.trim() ?? "";
          } catch {
            return "";
          }
        };

        /**
         * One-shot migration of legacy token sources into the plugin keychain (primary slot only):
         * plaintext `botToken`, `secret://` / `secret:` references and the old
         * shared `telegram:botToken` secret entry. Environment variables are no
         * longer read.
         */
        const migrateLegacyToken = async (): Promise<string> => {
          if (!slot.migrateLegacy || !slot.legacyMigratedKey) return "";
          let alreadyMigrated = false;
          try {
            alreadyMigrated = Boolean(
              await app.storage.get<boolean>(slot.legacyMigratedKey),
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
              await app.secrets.set(slot.secretKey, legacy);
              storedInKeychain = true;
            } catch {
              // Keep the in-memory token even when the keychain is unavailable.
            }
            if (storedInKeychain) {
              try {
                await app.storage.set(slot.legacyMigratedKey, true);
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

        /** Drop removed setting keys from the persisted plugin config (primary slot only). */
        const pruneLegacySettings = async (): Promise<void> => {
          if (!slot.migrateLegacy || !hasLegacyKeys() || !app.commands) return;
          for (const key of TELEGRAM_LEGACY_SETTING_KEYS) {
            if ((ctx.config as Record<string, unknown>)[key] === undefined) continue;
            try {
              await app.commands.invoke("plugin.settings.unset", {
                id: TELEGRAM_CHANNEL_ID,
                key,
              });
            } catch {
              console.warn(
                `[${slot.id}] Failed to prune legacy setting key "${key}"`,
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
          cachedSecretToken = slot.migrateLegacy ? await migrateLegacyToken() : "";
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
          if (slot.isPrimary || slotRegistered) {
            app.channels.notifyUpdated(slot.id);
          }
          if (slot.isPrimary || (slotRegistered && (Boolean(resolveToken()) || statusState.state === "error"))) {
            app.views.invalidate(TELEGRAM_PAGE_ID);
          }
        };

        // Lane → forum topic mapping of the bound group; hint changes refresh the views.
        const forumTopics = new ForumTopicRouter(
          app.storage,
          () => {
            app.channels.notifyUpdated(slot.id);
          },
          slot.forumTopicsStorageKey,
          (key, params) => ctx.t(key, params),
        );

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
            if (!isThreadMissingError(sanitizeTelegramError(err, resolveToken()))) throw err;
            const recreated = await forumTopics.recreate(bot.api, chatId, lane);
            return send(recreated === undefined ? {} : { message_thread_id: recreated });
          }
        };

        /** Resolves once every subscriber has handled the event; never rejects. */
        const emitInboundEvent = async (
          event: ChannelInboundEvent | TelegramPeerMigratedEvent,
        ): Promise<void> => {
          await Promise.allSettled(
            [...inboundSubscribers].map(async (sub) => sub(event as ChannelInboundEvent)),
          );
        };

        const readMigration = (
          message:
            | {
                readonly chat: { readonly id: number | string };
                readonly migrate_to_chat_id?: number;
                readonly migrate_from_chat_id?: number;
              }
            | undefined,
        ): { readonly from: string; readonly to: string } | undefined => {
          if (message?.migrate_to_chat_id !== undefined) {
            return { from: String(message.chat.id), to: String(message.migrate_to_chat_id) };
          }
          if (message?.migrate_from_chat_id !== undefined) {
            return { from: String(message.migrate_from_chat_id), to: String(message.chat.id) };
          }
          return undefined;
        };

        /** Reports a group→supergroup move of the bound group, muted or not. */
        const followMigration = async (
          migration: { readonly from: string; readonly to: string },
          timestamp: number,
        ): Promise<void> => {
          if ((await resolveBinding()).peerId !== migration.from) return;
          await emitInboundEvent({
            kind: "peer-migrated",
            channelId: slot.id,
            peerId: migration.from,
            newPeerId: migration.to,
            timestamp,
          });
        };

        const getOrCreateBot = (): { bot: Bot; token: string; key: string } | null => {
          const token = resolveToken();
          if (!token) return null;
          const apiRoot = normalizeBaseUrl(ctx.config.apiBaseUrl);
          const key = `${apiRoot}::${token}`;
          if (activeBot && activeBotKey === key) {
            return { bot: activeBot, token, key };
          }
          if (activeBotKey !== key) {
            resetActiveBot();
          }

          const bot = new Bot(token, {
            client: {
              apiRoot,
              fetch: fetchFn,
              baseFetchConfig: {},
            },
          });
          connectedAt = Date.now();

          const handleInboundMessage = async (gctx: {
            readonly update: { readonly update_id: number };
            readonly message?: {
              readonly message_id: number;
              readonly date?: number;
              readonly text?: string;
              readonly caption?: string;
              readonly entities?: readonly TelegramMessageEntity[];
              readonly caption_entities?: readonly TelegramMessageEntity[];
              readonly media_group_id?: string;
              readonly chat: {
                readonly id: number | string;
                readonly type?: string;
                readonly is_forum?: boolean;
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
              readonly sender_chat?: {
                readonly id: number | string;
                readonly title?: string;
                readonly username?: string;
              };
              readonly forward_origin?: unknown;
              readonly forward_from?: unknown;
              readonly forward_from_chat?: unknown;
              readonly forward_date?: number;
              readonly is_automatic_forward?: boolean;
              readonly reply_to_message?: {
                readonly message_id?: number;
                readonly text?: string;
                readonly caption?: string;
                readonly from?: { readonly id: number };
                readonly forum_topic_created?: unknown;
              } & TelegramMediaFields;
              readonly external_reply?: unknown;
              readonly quote?: { readonly text?: string };
            } & TelegramMediaFields;
          }) => {
            const msg = gctx.message;
            const hasText = msg?.text !== undefined;
            const rawText = hasText ? msg.text! : (msg?.caption ?? "");
            const entities = hasText ? msg.entities : msg?.caption_entities;
            const text = rawText.trim();
            const messageImage = msg ? extractMessageImage(msg) : undefined;
            if (!msg || (!text && !messageImage)) return;
            const chatId = String(msg.chat.id);
            // Muted bot drops inbound messages/commands/context without replying;
            // pollUpdates still advances offset so unmuting never replays them.
            if (isMuted()) return;
            noteMessage(chatId, msg.message_id);
            // Private chats always reach Core (bind codes included). Groups only when this exact
            // chat is the bound peer, except for a well-formed bind command, which Core validates.
            // Core decides per message whether the sender is the owner.
            // Fail closed when chat.type is absent.
            const isGroup =
              msg.chat.type === "group" || msg.chat.type === "supergroup";
            const bindCommand =
              isGroup && hasText ? GROUP_BIND_COMMAND.exec(text) : null;
            const bindTarget = bindCommand?.[1]?.toLowerCase();
            if (bindTarget && bindTarget !== currentBotUsername()?.toLowerCase()) return;
            if (msg.chat.type !== "private" && !bindCommand) {
              if (!isGroup) return;
              const bound = await resolveBinding();
              if (!bound.peerId || bound.peerId !== chatId) return;
              if (isMuted()) return;
            }

            const topicKey = isGroup ? contextTopicKeyOf(msg) : "main";
            const isAutoForward = Boolean(isGroup && msg.is_automatic_forward === true);
            const isChannelIdentity = Boolean(
              isGroup &&
                msg.sender_chat !== undefined &&
                String(msg.sender_chat.id) !== chatId &&
                !isAutoForward,
            );
            const senderId = msg.from ? String(msg.from.id) : undefined;
            // Anonymous group admins post as the chat itself (`sender_chat.id === chat.id`).
            const anonymousAdmin =
              isGroup && msg.sender_chat !== undefined && String(msg.sender_chat.id) === chatId;
            const senderKey = anonymousAdmin
              ? `anon-admin:${chatId}`
              : isChannelIdentity
                ? `channel:${String(msg.sender_chat!.id)}`
                : senderId
                  ? `user:${senderId}`
                  : undefined;
            const channelLabel = msg.sender_chat
              ? msg.sender_chat.title ||
                (msg.sender_chat.username ? `@${msg.sender_chat.username}` : String(msg.sender_chat.id))
              : undefined;
            const senderIsBot = Boolean(
              (msg.from?.is_bot && !anonymousAdmin) || isChannelIdentity,
            );
            // Prefer getMe().id / botInfo.id for this bot; fall back to its own token prefix.
            const ownBotId =
              knownBotId ??
              (activeBot?.isInited() ? activeBot.botInfo.id : undefined) ??
              extractBotId(token);
            const ownBotUsername = currentBotUsername();
            // In forum groups, Telegram may populate `reply_to_message` with the topic's
            // `forum_topic_created` service message. It is not a reply to a person or bot.
            const isTopicServiceReply =
              msg.reply_to_message !== undefined &&
              msg.reply_to_message.forum_topic_created != null;
            const effectiveReplyTo = isTopicServiceReply
              ? undefined
              : msg.reply_to_message;
            const replyToSenderIsSelf =
              effectiveReplyTo !== undefined &&
              ownBotId !== undefined &&
              effectiveReplyTo.from?.id === ownBotId;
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
                (effectiveReplyTo &&
                  effectiveReplyTo.from?.id !== ownBotId),
            );
            const isCommand = isTelegramCommandText(text);
            const addressed = isGroup
              ? !isAutoForward &&
                (isBotMentionedInEntities(
                  rawText,
                  entities,
                  ownBotId,
                  ownBotUsername,
                ) ||
                  replyToSenderIsSelf)
              : true;
            // Anonymous admins arrive as `@GroupAnonymousBot`; keep the username so Core can match
            // the identity recorded at bind time (legacy group-binding migration).
            const senderName = msg.from?.username
              ? `@${msg.from.username}`
              : [msg.from?.first_name, msg.from?.last_name]
                  .filter(Boolean)
                  .join(" ") || "Telegram User";
            const contextSenderName = isAutoForward
              ? ctx.t("context.autoForward", { channel: channelLabel ?? chatId })
              : isChannelIdentity
                ? ctx.t("context.channelIdentity", {
                    channel: channelLabel ?? String(msg.sender_chat!.id),
                  })
                : anonymousAdmin
                  ? ctx.t("context.anonymousAdmin")
                  : senderName;
            const timestamp = (msg.date ?? Math.floor(Date.now() / 1000)) * 1000;
            // Messages in General carry no topic; only a mapped topic tags the lane.
            const lane =
              isGroup && msg.is_topic_message === true && msg.message_thread_id !== undefined
                ? await forumTopics.laneOf(chatId, msg.message_thread_id)
                : undefined;
            const threadId =
              isGroup && msg.is_topic_message === true && msg.message_thread_id !== undefined
                ? String(msg.message_thread_id)
                : undefined;

            if (bindCommand) {
              // Awaited so the stored binding is visible to the next update. Kept out of the
              // message log: any stranger's group can send these.
              const bindEvent: TelegramInboundTextEvent = {
                kind: "text",
                channelId: slot.id,
                peerId: chatId,
                ...(senderId ? { senderId } : {}),
                ...(senderKey ? { senderKey } : {}),
                senderName,
                text,
                messageId: String(msg.message_id),
                chatType: "group",
                ...(lane ? { lane } : {}),
                ...(threadId ? { threadId } : {}),
                ...(forwarded ? { forwarded: true } : {}),
                ...(quoted ? { quoted: true } : {}),
                ...(replyToSenderIsSelf ? { replyToSenderIsSelf: true } : {}),
                ...(senderIsBot ? { senderIsBot: true } : {}),
                addressed: true,
                timestamp,
              };
              await emitInboundEvent(bindEvent);
              return;
            }

            const item: PendingInboundItem = {
              updateId: gctx.update.update_id,
              messageId: msg.message_id,
              chatId,
              topicKey,
              isGroup,
              ...(senderId ? { senderId } : {}),
              ...(senderKey ? { senderKey } : {}),
              senderName,
              senderIsBot,
              autoForward: isAutoForward,
              channelIdentity: isChannelIdentity,
              contextSenderName,
              text,
              isCommand,
              ...(messageImage ? { messageImage } : {}),
              ...(effectiveReplyTo !== undefined ? { effectiveReplyTo } : {}),
              externalReply: msg.external_reply !== undefined,
              ...(msg.quote?.text !== undefined ? { quoteText: msg.quote.text } : {}),
              ...(ownBotId !== undefined ? { ownBotId } : {}),
              forwarded,
              quoted,
              addressed,
              ...(lane ? { lane } : {}),
              ...(threadId ? { threadId } : {}),
              timestamp,
            };

            const mediaGroupId =
              typeof msg.media_group_id === "string" && msg.media_group_id.trim()
                ? msg.media_group_id.trim()
                : undefined;
            if (mediaGroupId && !isAutoForward) {
              enqueueAlbumItem(mediaGroupId, item);
              return;
            }
            finalizeInboundBatch([item]);
          };

          bot.on(
            ["message:text", "message:caption", "message:photo", "message:document"],
            async (gctx) => {
              await handleInboundMessage(gctx);
            },
          );

          bot.on("my_chat_member", async (gctx) => {
            const chat = gctx.myChatMember.chat;
            if (chat.type === "private") return;
            const bound = await resolveBinding();
            // Leaving cannot be undone by the bot, so stay whenever the group may be the owner's.
            if (bound.unreadable) return;
            if (bound.peerId && bound.peerId === String(chat.id)) return;
            if (bound.peerId && bound.peerId === batchMigrations.get(String(chat.id))) return;
            // Joined before this connection started (e.g. invited before the token was saved).
            // Telegram dates have second precision, so the same second counts as before.
            if (gctx.myChatMember.date * 1000 < connectedAt) return;
            // The owner is binding right now and may have just invited the bot.
            if (pendingBindExpiresAt > Date.now()) return;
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
            if (!parsed || !cq.message || isMuted()) {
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
              await answer(ctx.t("card.alreadyHandled"));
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
            const label =
              findPressedButtonLabel(cq.message.reply_markup, cq.data) ??
              ctx.t("card.fallbackAction");
            await answer(ctx.t("card.submitted", { label }));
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
                      ctx.t("card.selected", {
                        label,
                        time: formatClockHHmm(new Date(pressedAt)),
                      }),
                    ),
                    { reply_markup: { inline_keyboard: [] } },
                  );
            await terminalEdit.catch((err: unknown) => {
              const reason = sanitizeTelegramError(err, token);
              if (!/message is not modified/i.test(reason)) {
                console.warn(
                  `[${slot.id}] failed to mark card as handled: chat_id=${cq.message?.chat.id} message_id=${cq.message?.message_id} reason=${reason}`,
                );
              }
            });

            const senderName = cq.from.username
              ? `@${cq.from.username}`
              : [cq.from.first_name, cq.from.last_name]
                  .filter(Boolean)
                  .join(" ") || "Telegram User";

            void emitInboundEvent({
              kind: "action",
              channelId: slot.id,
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
          return { bot, token, key };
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
            const msg = ctx.t("error.tokenNotConfigured", { name: slot.name });
            updateStatus({ state: "disconnected", error: msg });
            return { ok: false, message: msg };
          }
          try {
            const me = await entry.bot.api.getMe();
            if (disposed || resolveToken() !== entry.token) {
              return { ok: false, message: ctx.t("error.configChanged") };
            }
            const account = recordBotInfo(me);
            await syncBotProfile(entry.bot, entry.key);
            updateStatus({ state: "connected", account });
            return {
              ok: true,
              account,
              message: ctx.t("status.connectedBot", { name: slot.name, account }),
            };
          } catch (err) {
            if (disposed || resolveToken() !== entry.token) {
              return { ok: false, message: ctx.t("error.configChanged") };
            }
            const msg = sanitizeTelegramError(err, entry.token);
            updateStatus({ state: "error", error: msg });
            return { ok: false, message: msg };
          }
        };

        const mutedError = () => ctx.t("error.muted", { name: slot.name });

        const sendChunkedText = async (
          entry: { readonly bot: Bot; readonly token: string },
          chatId: string,
          text: string,
          format: "plain" | "markdown" | undefined,
          opts: {
            readonly lane: ChannelLane;
            readonly replyTo?: string;
            readonly replyMarkup?: TelegramInlineKeyboardMarkup;
          },
        ): Promise<TelegramChannelSendResult & { readonly empty?: true }> => {
          const chunks = buildTelegramOutboundChunks(
            text,
            format,
            renderMarkdownToTelegramHtml,
            renderPlainTextToTelegramHtml,
            TELEGRAM_SAFE_CHUNK_SIZE,
          );
          if (chunks.length === 0) {
            return {
              ok: false,
              target: chatId,
              error: ctx.t("error.emptyMessage"),
              empty: true,
            };
          }
          const replyId = opts.replyTo ? Number(opts.replyTo) : Number.NaN;
          const wantReply = Number.isInteger(replyId) && replyId > 0;
          const hasMarkup =
            opts.replyMarkup !== undefined &&
            opts.replyMarkup.inline_keyboard.length > 0;
          const sentIds: string[] = [];
          let lastTarget = chatId;

          try {
            for (let i = 0; i < chunks.length; i++) {
              const chunk = chunks[i]!;
              const isFirst = i === 0;
              const isLast = i === chunks.length - 1;
              let useHtml = chunk.html !== undefined;
              let useReply = isFirst && wantReply;

              const sent = await sendInLane(entry.bot, chatId, opts.lane, async (thread) => {
                for (;;) {
                  const payloadText = useHtml ? chunk.html! : chunk.plain;
                  try {
                    return await entry.bot.api.sendMessage(chatId, payloadText, {
                      ...(useHtml ? { parse_mode: "HTML" as const } : {}),
                      ...thread,
                      ...(useReply
                        ? { reply_parameters: { message_id: replyId } }
                        : {}),
                      ...(isLast && hasMarkup
                        ? {
                            reply_markup:
                              opts.replyMarkup as Parameters<
                                typeof entry.bot.api.sendMessage
                              >[2] extends { reply_markup?: infer M }
                                ? M
                                : never,
                          }
                        : {}),
                    });
                  } catch (err) {
                    const status =
                      err instanceof GrammyError ? err.error_code : undefined;
                    const detail = sanitizeTelegramError(err, entry.token);
                    if (
                      useReply &&
                      status === 400 &&
                      isTelegramReplyNotFoundError(detail)
                    ) {
                      useReply = false;
                      continue;
                    }
                    if (
                      useHtml &&
                      status === 400 &&
                      isTelegramHtmlParseError(detail)
                    ) {
                      useHtml = false;
                      continue;
                    }
                    throw err;
                  }
                }
              });

              lastTarget = String(sent.chat.id);
              sentIds.push(String(sent.message_id));
              noteMessage(lastTarget, sent.message_id);
            }
            return {
              ok: true,
              messageId: sentIds[0],
              ...(sentIds.length > 1 ? { messageIds: sentIds } : {}),
              target: lastTarget,
            };
          } catch (err) {
            const error = sanitizeTelegramError(err, entry.token);
            return {
              ok: false,
              target: chatId,
              ...(sentIds.length > 0
                ? { messageId: sentIds[0], messageIds: sentIds }
                : {}),
              error,
            };
          }
        };

        const sendMessage = async (
          message: TelegramOutboundMessage,
        ): Promise<TelegramChannelSendResult> => {
          await initialTokenReady;
          const chatId =
            (message.target ?? "").trim() || (await resolveDefaultChatId());
          if (isMuted()) {
            return {
              ok: false,
              ...(chatId ? { target: chatId } : {}),
              error: mutedError(),
            };
          }
          if (!chatId) {
            return {
              ok: false,
              error: ctx.t("error.missingTargetBind"),
            };
          }
          const entry = getOrCreateBot();
          if (!entry) {
            return {
              ok: false,
              target: chatId,
              error: ctx.t("error.tokenNotConfigured", { name: slot.name }),
            };
          }
          const { empty, ...result } = await sendChunkedText(entry, chatId, message.text, message.format, {
            lane: message.lane ?? "secretary",
            replyTo: message.replyTo,
            replyMarkup: message.replyMarkup,
          });
          if (result.ok) {
            if (statusState.state !== "connected") {
              if (!disposed && resolveToken() === entry.token) {
                updateStatus({ ...statusState, state: "connected", error: undefined });
              }
            } else {
              app.views.invalidate(TELEGRAM_PAGE_ID);
            }
          } else if (
            result.error &&
            !empty &&
            !disposed &&
            resolveToken() === entry.token
          ) {
            updateStatus({ ...statusState, state: "error", error: result.error });
          }
          return result;
        };

        const sendCard = async (
          target: string,
          card: ChannelActionCard,
          options?: ChannelLaneOptions,
        ): Promise<TelegramChannelSendResult> => {
          await initialTokenReady;
          const chatId = target.trim() || (await resolveDefaultChatId());
          if (isMuted()) {
            return {
              ok: false,
              ...(chatId ? { target: chatId } : {}),
              error: mutedError(),
            };
          }
          if (!chatId) {
            return { ok: false, error: ctx.t("error.missingTarget") };
          }
          const entry = getOrCreateBot();
          if (!entry) {
            return {
              ok: false,
              target: chatId,
              error: ctx.t("error.tokenNotConfigured", { name: slot.name }),
            };
          }

          const keyboard = buildTelegramCardKeyboard(card, (key, params) => ctx.t(key, params));
          const bodyLines = [card.title.trim()];
          if (card.body.trim()) bodyLines.push("", card.body.trim());
          if (card.actions.length === 0) bodyLines.push("", ctx.t("card.handleInMira"));

          const { empty: _empty, ...result } = await sendChunkedText(
            entry,
            chatId,
            bodyLines.join("\n"),
            "plain",
            {
              lane: options?.lane ?? "secretary",
              replyMarkup: keyboard,
            },
          );
          if (result.ok) {
            if (statusState.state !== "connected" && !disposed && resolveToken() === entry.token) {
              updateStatus({ ...statusState, state: "connected", error: undefined });
            }
          } else if (result.error && !disposed && resolveToken() === entry.token) {
            updateStatus({ ...statusState, state: "error", error: result.error });
          }
          return result;
        };

        const editCard = async (
          target: string,
          messageRef: string,
          updatedText: string,
          options?: ChannelEditCardOptions,
        ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
          await initialTokenReady;
          if (isMuted()) {
            return { ok: false, error: mutedError() };
          }
          const entry = getOrCreateBot();
          if (!entry) {
            return { ok: false, error: ctx.t("error.tokenNotConfigured", { name: slot.name }) };
          }
          const msgId = Number(messageRef);
          if (!Number.isInteger(msgId) || msgId <= 0) {
            return { ok: false, error: `Invalid Telegram message_id "${messageRef}"` };
          }
          const activeCard = options?.card;
          const html = activeCard
            ? renderCardToTelegramHtml(activeCard, (key, params) => ctx.t(key, params))
            : renderOutboundTextToTelegramHtml(updatedText);
          const keyboard = activeCard
            ? buildTelegramCardKeyboard(activeCard, (key, params) => ctx.t(key, params))
            : undefined;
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

        const editText = async (
          target: string,
          messageId: string,
          text: string,
          options?: { readonly format?: "plain" | "markdown" },
        ): Promise<TelegramEditTextResult> => {
          await initialTokenReady;
          if (isMuted()) {
            return { ok: false, error: mutedError() };
          }
          const chatId = target.trim();
          if (!chatId) {
            return { ok: false, error: ctx.t("error.missingTarget") };
          }
          const msgId = Number(messageId);
          if (!Number.isInteger(msgId) || msgId <= 0) {
            return { ok: false, error: `Invalid Telegram message_id "${messageId}"` };
          }
          const entry = getOrCreateBot();
          if (!entry) {
            return { ok: false, error: ctx.t("error.tokenNotConfigured", { name: slot.name }) };
          }
          const plainTrimmed = sliceByCodeUnitsSafe(
            (options?.format === "markdown"
              ? renderMarkdownToReadablePlain(text)
              : stripMiraDeepLinks(text)
            ).trim(),
            TELEGRAM_MESSAGE_LIMIT,
          )[0];
          if (!plainTrimmed) {
            return { ok: false, error: ctx.t("error.emptyMessage") };
          }
          const renderedHtml = renderOutboundTextToTelegramHtml(text, options?.format);
          let useHtml = renderedHtml.length <= TELEGRAM_MESSAGE_LIMIT;
          let retriedRateLimit = false;

          for (;;) {
            if (disposed || isMuted()) {
              return {
                ok: false,
                error: isMuted() ? mutedError() : ctx.t("error.pluginDisabled"),
              };
            }
            try {
              await entry.bot.api.editMessageText(
                chatId,
                msgId,
                useHtml ? renderedHtml : plainTrimmed,
                useHtml ? { parse_mode: "HTML" as const } : {},
              );
              return { ok: true };
            } catch (err) {
              const status =
                err instanceof GrammyError ? err.error_code : undefined;
              const error = sanitizeTelegramError(err, entry.token);
              if (error.toLowerCase().includes("message is not modified")) {
                return { ok: true };
              }
              if (
                useHtml &&
                status === 400 &&
                isTelegramHtmlParseError(error)
              ) {
                useHtml = false;
                continue;
              }
              if (status === 429 && err instanceof GrammyError) {
                const retryAfterSec = err.parameters?.retry_after;
                const retryAfterMs =
                  typeof retryAfterSec === "number" &&
                  Number.isFinite(retryAfterSec) &&
                  retryAfterSec > 0
                    ? Math.ceil(retryAfterSec * 1000)
                    : undefined;
                if (
                  !retriedRateLimit &&
                  retryAfterSec !== undefined &&
                  retryAfterSec > 0 &&
                  retryAfterSec <= 30
                ) {
                  retriedRateLimit = true;
                  await waitMsCancellable(retryAfterMs!);
                  continue;
                }
                return {
                  ok: false,
                  error,
                  ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                };
              }
              return { ok: false, error };
            }
          }
        };

        const sendImages = async (
          target: string,
          images: readonly OutboundImageInput[],
          options?: SendImagesOptions,
        ): Promise<TelegramChannelSendResult> => {
          await initialTokenReady;
          const chatId = target.trim() || (await resolveDefaultChatId());
          if (isMuted()) {
            return {
              ok: false,
              ...(chatId ? { target: chatId } : {}),
              error: mutedError(),
            };
          }
          if (!chatId) {
            return { ok: false, error: ctx.t("error.missingTarget") };
          }
          const validated = validateOutboundImages(images);
          if (!validated.ok) {
            return { ok: false, target: chatId, error: validated.error };
          }
          const entry = getOrCreateBot();
          if (!entry) {
            return {
              ok: false,
              target: chatId,
              error: ctx.t("error.tokenNotConfigured", { name: slot.name }),
            };
          }

          const lane = options?.lane ?? "secretary";
          const rawCaption =
            typeof options?.caption === "string" ? options.caption : "";
          const [firstCaption, extraCaption] =
            rawCaption.length > 0
              ? sliceByCodeUnitsSafe(rawCaption, TELEGRAM_CAPTION_LIMIT)
              : ["", ""];
          const replyId = options?.replyTo ? Number(options.replyTo) : Number.NaN;
          let wantReply = Number.isInteger(replyId) && replyId > 0;
          let captionPending = firstCaption.length > 0;
          const stills = validated.items.filter((i) => i.mimeType !== "image/gif");
          const gifs = validated.items.filter((i) => i.mimeType === "image/gif");
          const sentIds: string[] = [];
          let lastTarget = chatId;

          const callWithOptionalReply = async <T>(
            invoke: (withReply: boolean) => Promise<T>,
          ): Promise<T> => {
            if (!wantReply) return invoke(false);
            try {
              return await invoke(true);
            } catch (err) {
              const status =
                err instanceof GrammyError ? err.error_code : undefined;
              const detail = sanitizeTelegramError(err, entry.token);
              if (status === 400 && isTelegramReplyNotFoundError(detail)) {
                return invoke(false);
              }
              throw err;
            }
          };

          try {
            if (stills.length === 1) {
              const one = stills[0]!;
              const cap = captionPending ? firstCaption : undefined;
              const sent = await sendInLane(entry.bot, chatId, lane, (thread) =>
                callWithOptionalReply((withReply) =>
                  entry.bot.api.sendPhoto(
                    chatId,
                    new InputFile(one.data, one.fileName),
                    {
                      ...thread,
                      ...(cap ? { caption: cap } : {}),
                      ...(withReply
                        ? { reply_parameters: { message_id: replyId } }
                        : {}),
                    },
                  ),
                ),
              );
              lastTarget = String(sent.chat.id);
              sentIds.push(String(sent.message_id));
              noteMessage(lastTarget, sent.message_id);
              captionPending = false;
            } else if (stills.length > 1) {
              const cap = captionPending ? firstCaption : undefined;
              const mediaGroup = stills.map((item, idx) => ({
                type: "photo" as const,
                media: new InputFile(item.data, item.fileName),
                ...(idx === 0 && cap ? { caption: cap } : {}),
              }));
              const sentList = await sendInLane(entry.bot, chatId, lane, (thread) =>
                callWithOptionalReply((withReply) =>
                  entry.bot.api.sendMediaGroup(chatId, mediaGroup, {
                    ...thread,
                    ...(withReply
                      ? { reply_parameters: { message_id: replyId } }
                      : {}),
                  }),
                ),
              );
              for (const msg of sentList) {
                lastTarget = String(msg.chat.id);
                sentIds.push(String(msg.message_id));
                noteMessage(lastTarget, msg.message_id);
              }
              captionPending = false;
            }

            if (stills.length > 0) wantReply = false;

            for (const gif of gifs) {
              const cap = captionPending ? firstCaption : undefined;
              const sent = await sendInLane(entry.bot, chatId, lane, (thread) =>
                callWithOptionalReply((withReply) =>
                  entry.bot.api.sendAnimation(
                    chatId,
                    new InputFile(gif.data, gif.fileName),
                    {
                      ...thread,
                      ...(cap ? { caption: cap } : {}),
                      ...(withReply
                        ? { reply_parameters: { message_id: replyId } }
                        : {}),
                    },
                  ),
                ),
              );
              lastTarget = String(sent.chat.id);
              sentIds.push(String(sent.message_id));
              noteMessage(lastTarget, sent.message_id);
              captionPending = false;
              wantReply = false;
            }

            if (extraCaption.trim().length > 0) {
              const tailResult = await sendChunkedText(
                entry,
                chatId,
                extraCaption,
                "plain",
                { lane },
              );
              if (!tailResult.ok) {
                const tailIds =
                  tailResult.messageIds ??
                  (tailResult.messageId ? [tailResult.messageId] : []);
                return {
                  ok: false,
                  target: lastTarget,
                  ...(sentIds.length > 0
                    ? {
                        messageId: sentIds[0],
                        messageIds: [...sentIds, ...tailIds],
                      }
                    : {}),
                  error: tailResult.error,
                };
              }
              if (tailResult.messageIds) {
                sentIds.push(...tailResult.messageIds);
              } else if (tailResult.messageId) {
                sentIds.push(tailResult.messageId);
              }
            }

            return {
              ok: true,
              messageId: sentIds[0],
              messageIds: sentIds,
              target: lastTarget,
            };
          } catch (err) {
            const error = sanitizeTelegramError(err, entry.token);
            return {
              ok: false,
              target: chatId,
              ...(sentIds.length > 0
                ? { messageId: sentIds[0], messageIds: sentIds }
                : {}),
              error,
            };
          }
        };

        const sendTyping = async (target: string, options?: ChannelLaneOptions): Promise<void> => {
          await initialTokenReady;
          if (isMuted()) return;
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
          await initialTokenReady;
          const entry = getOrCreateBot();
          if (!entry) {
            return {
              ok: false,
              error: ctx.t("error.tokenNotConfigured", { name: slot.name }),
            };
          }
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
          await initialTokenReady;
          const entry = getOrCreateBot();
          if (!entry) {
            return {
              ok: false,
              received: 0,
              message: ctx.t("error.tokenNotConfigured", { name: slot.name }),
            };
          }

          const prevOffset =
            (await app.storage.get<number>(slot.offsetKey)) ?? 0;
          try {
            if (!entry.bot.isInited()) {
              await entry.bot.init();
            }
            if (disposed || signal?.aborted || resolveToken() !== entry.token) {
              return { ok: true, received: 0, message: ctx.t("poll.stopped") };
            }
            const account = recordBotInfo(entry.bot.botInfo);
            await syncBotProfile(entry.bot, entry.key);
            const updates = await entry.bot.api.getUpdates(
              {
                ...(prevOffset > 0 ? { offset: prevOffset + 1 } : {}),
                timeout: waitSeconds,
                allowed_updates: ["message", "callback_query", "my_chat_member"],
              },
              signal as unknown as Parameters<typeof entry.bot.api.getUpdates>[1],
            );

            // A join event for the new supergroup may precede the migration message itself.
            const migrations = new Map<string, string>();
            for (const update of updates) {
              const migration = readMigration(update.message);
              if (migration) migrations.set(migration.to, migration.from);
            }
            batchMigrations = migrations;

            let maxUpdateId = prevOffset;
            for (const update of updates) {
              if (disposed || signal?.aborted || resolveToken() !== entry.token) {
                break;
              }
              if (update.update_id > maxUpdateId) {
                maxUpdateId = update.update_id;
              }
              const migration = readMigration(update.message);
              if (migration) {
                await followMigration(migration, update.message!.date * 1000);
              }
              await entry.bot.handleUpdate(update);
            }

            if (maxUpdateId > prevOffset) {
              await app.storage.set(slot.offsetKey, maxUpdateId);
            }
            if (disposed || signal?.aborted || resolveToken() !== entry.token) {
              return { ok: true, received: 0, message: ctx.t("poll.stopped") };
            }
            if (updates.length > 0) {
              app.views.invalidate(TELEGRAM_PAGE_ID);
            }
            if (statusState.state !== "connected" || !statusState.account) {
              updateStatus({ ...statusState, state: "connected", account, error: undefined });
            }
            return {
              ok: true,
              received: updates.length,
              message:
                updates.length > 0
                  ? ctx.t("poll.received", { count: updates.length, name: slot.name })
                  : ctx.t("poll.empty", { name: slot.name }),
            };
          } catch (err) {
            if (disposed || signal?.aborted || resolveToken() !== entry.token) {
              return { ok: true, received: 0, message: ctx.t("poll.stopped") };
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
          if (disposed || !slotRegistered || options.autoPoll === false || !resolveToken()) {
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

        const readSecondBotDisabled = async (): Promise<boolean> => {
          if (slot.isPrimary) return false;
          try {
            return Boolean(await app.storage.get<boolean>(STORAGE_SECOND_BOT_DISABLED_KEY));
          } catch {
            return false;
          }
        };

        const persistSecondBotDisabled = async (disabled: boolean): Promise<void> => {
          if (slot.isPrimary) return;
          secondBotExplicitlyDisabled = disabled;
          try {
            await app.storage.set(STORAGE_SECOND_BOT_DISABLED_KEY, disabled);
          } catch {
            // Best-effort persistence across Core restarts.
          }
        };

        const activateSlotContributions = (notify = true): void => {
          if (slotRegistered) return;
          slotRegistered = true;
          contributionUnsubs = [
            ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider),
            ctx.contribute(COMMAND_CONTRIBUTION_POINT, testCmd),
            ctx.contribute(COMMAND_CONTRIBUTION_POINT, pollCmd),
            ctx.contribute(COMMAND_CONTRIBUTION_POINT, setTokenCmd),
            ctx.contribute(COMMAND_CONTRIBUTION_POINT, clearTokenCmd),
            ctx.contribute(COMMAND_CONTRIBUTION_POINT, tokenStatusCmd),
          ];
          if (notify) {
            app.channels.notifyUpdated(slot.id);
            app.views.invalidate(TELEGRAM_PAGE_ID);
          }
        };

        const deactivateSlotContributions = (): void => {
          stopPollingLoop();
          clearAllTransientBuffers();
          clearRetryTimers();
          imageRefs.clear();
          inboundSubscribers.clear();
          if (!slotRegistered) return;
          slotRegistered = false;
          const unsubs = contributionUnsubs;
          contributionUnsubs = [];
          for (const unsub of unsubs) {
            unsub();
          }
          app.channels.notifyUpdated(slot.id);
          app.views.invalidate(TELEGRAM_PAGE_ID);
        };

        const startActiveBotIfReady = async (): Promise<void> => {
          if (disposed || !slotRegistered) return;
          const token = resolveToken();
          const hasToken = Boolean(token);
          if (hasToken && !slot.isPrimary) {
            await Promise.all(
              runtimes.filter((r) => r.slot.isPrimary).map((r) => r.waitReady()),
            );
            if (disposed || !slotRegistered) return;
            const conflict = findDuplicateSlotSync(slot.id, token, knownBotId);
            if (conflict) {
              stopPollingLoop();
              updateStatus({
                state: "error",
                error: duplicateTokenMessage((key, params) => ctx.t(key, params), conflict.name, slot.name),
              });
              return;
            }
          }
          statusState = {
            ...statusState,
            state: hasToken ? "connected" : "disconnected",
            pushReachable: hasToken,
            error: undefined,
            updatedAt: Date.now(),
          };
          if (hasToken) {
            ensurePollingLoop();
            app.channels.notifyUpdated(slot.id);
            void testConnection().catch(() => {});
          } else if (slot.isPrimary) {
            app.channels.notifyUpdated(slot.id);
          }
        };

        initialTokenReady = (async () => {
          await refreshSecretToken();
          if (!slot.isPrimary) {
            const storedDisabled = await readSecondBotDisabled();
            if (!secondBotToggleTouched && !prevEnableSecondBot) {
              secondBotExplicitlyDisabled = storedDisabled;
            }
          }
        })();
        void initialTokenReady.then(async () => {
          if (disposed) return;
          const hasToken = Boolean(resolveToken());
          if (!slot.isPrimary) {
            const shouldEnable =
              prevEnableSecondBot || (hasToken && !secondBotExplicitlyDisabled);
            if (!shouldEnable) {
              statusState = {
                state: "disconnected",
                pushReachable: false,
                updatedAt: Date.now(),
              };
              return;
            }
            if (!slotRegistered) {
              activateSlotContributions(true);
            }
          }
          await startActiveBotIfReady();
          // Only drop the plaintext token once it is safely stored in the keychain.
          if (slot.migrateLegacy && (!readLegacyString("botToken") || (await readKeychainToken()))) {
            await pruneLegacySettings();
          }
        });

        const loadInboundImage = async (
          ref: string,
          loadOpts: LoadInboundImageOptions,
        ): Promise<LoadedInboundImage> => {
          await initialTokenReady;
          const maxBytes = loadOpts?.maxBytes;
          if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
            throw new Error("Invalid maxBytes limit");
          }
          const callerSignal = loadOpts.signal;
          if (callerSignal?.aborted) {
            throw new Error("Image download aborted");
          }
          const refEntry = resolveImageRef(ref);
          if (!refEntry) {
            throw new Error("Image reference is invalid or expired");
          }
          const entry = getOrCreateBot();
          if (!entry) {
            throw new Error(ctx.t("error.tokenNotConfigured", { name: slot.name }));
          }

          const combinedController = new AbortController();
          let abortedBySize = false;
          let abortedByTimeout = false;
          let abortedByCaller = false;
          const onCallerAbort = () => {
            abortedByCaller = true;
            combinedController.abort();
          };
          callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
          const timeoutTimer = setTimeout(() => {
            abortedByTimeout = true;
            combinedController.abort();
          }, Math.max(1, imageDownloadTimeoutMs));

          let downloadUrl: string | undefined;
          try {
            const fileInfo = await entry.bot.api.getFile(
              refEntry.fileId,
              combinedController.signal as unknown as Parameters<typeof entry.bot.api.getFile>[1],
            );
            if (
              typeof fileInfo.file_size === "number" &&
              Number.isFinite(fileInfo.file_size) &&
              fileInfo.file_size > maxBytes
            ) {
              throw new Error(`Image exceeds maxBytes limit (${maxBytes})`);
            }
            const safeFilePath = sanitizeTelegramFilePath(fileInfo.file_path);
            if (!safeFilePath) {
              throw new Error("Telegram returned an invalid file path");
            }
            const apiRoot = normalizeBaseUrl(ctx.config.apiBaseUrl);
            downloadUrl = `${apiRoot}/file/bot${entry.token}/${safeFilePath}`;

            const res = await fetchFn(downloadUrl, {
              signal: combinedController.signal,
              redirect: "manual",
            });
            if (res.status >= 300 && res.status < 400) {
              await res.body?.cancel().catch(() => {});
              throw new Error("Image download redirect rejected");
            }
            if (!res.ok) {
              await res.body?.cancel().catch(() => {});
              throw new Error(`Image download failed (HTTP ${res.status})`);
            }

            const contentLengthHeader = res.headers.get("content-length");
            if (contentLengthHeader) {
              const declaredLength = Number(contentLengthHeader.trim());
              if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
                await res.body?.cancel().catch(() => {});
                throw new Error(`Image exceeds maxBytes limit (${maxBytes})`);
              }
            }

            let data: Uint8Array;
            if (res.body) {
              const reader = res.body.getReader();
              const chunks: Uint8Array[] = [];
              let total = 0;
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (!value || value.byteLength === 0) continue;
                  total += value.byteLength;
                  if (total > maxBytes) {
                    abortedBySize = true;
                    combinedController.abort();
                    await reader.cancel().catch(() => {});
                    throw new Error(`Image exceeds maxBytes limit (${maxBytes})`);
                  }
                  chunks.push(value);
                }
              } finally {
                reader.releaseLock();
              }
              data = concatChunks(chunks, total);
            } else {
              const buf = new Uint8Array(await res.arrayBuffer());
              if (buf.byteLength > maxBytes) {
                throw new Error(`Image exceeds maxBytes limit (${maxBytes})`);
              }
              data = buf;
            }

            const detectedMime = detectImageMimeType(data);
            if (!detectedMime) {
              throw new Error(
                "Downloaded file is not a supported image (JPEG, PNG, or WebP)",
              );
            }
            return { mimeType: detectedMime, data };
          } catch (err) {
            if (abortedBySize) {
              throw new Error(`Image exceeds maxBytes limit (${maxBytes})`);
            }
            if (abortedByTimeout) {
              throw new Error("Image download timed out");
            }
            if (abortedByCaller) {
              throw new Error("Image download aborted");
            }
            throw new Error(sanitizeTelegramError(err, entry.token, downloadUrl));
          } finally {
            clearTimeout(timeoutTimer);
            callerSignal?.removeEventListener("abort", onCallerAbort);
          }
        };

        const provider: TelegramChannelProvider = {
          id: slot.id,
          name: slot.name,
          get description() {
            return ctx.t(slot.descriptionKey);
          },
          icon: "send",
          caps: {
            buttons: true,
            proactive: true,
            markdown: true,
          },
          groupBinding: {
            command(code) {
              const username = currentBotUsername();
              return username ? `/bind@${username} ${code}` : undefined;
            },
            pendingChanged(pending) {
              pendingBindExpiresAt = pending?.expiresAt ?? 0;
            },
          },
          setup(language: UiLanguage): ChannelSetupView {
            return {
              configured: Boolean(resolveToken()),
              label: "Bot Token",
              guide: lookupTelegramMessage(
                language,
                slot.isPrimary ? "setup.guide.primary" : "setup.guide.secondary",
              ),
              placeholder: "123456789:ABCdefGHIjklMNOpqrSTUvwxYZ",
              saveCommand: `${slot.commandDomain}.setToken`,
              clearCommand: `${slot.commandDomain}.clearToken`,
            };
          },
          status: () => statusState,
          send: (msg) => sendMessage(msg),
          sendCard: (target, card, options) => sendCard(target, card, options),
          editCard: (target, messageRef, updatedText, options) =>
            editCard(target, messageRef, updatedText, options),
          editText: (target, messageId, text, options) =>
            editText(target, messageId, text, options),
          sendImages: (target, images, options) =>
            sendImages(target, images, options),
          sendTyping: (target, options) => sendTyping(target, options),
          topics: (target) => forumTopics.view(target.trim()),
          syncTopics: (target) => syncTopics(target),
          clearChat: (target) => clearChat(target),
          loadInboundImage: (ref, loadOpts) => loadInboundImage(ref, loadOpts),
          onInbound(handler) {
            inboundSubscribers.add(handler);
            // Long polling runs whenever a token exists (no separate toggle).
            if (slotRegistered && !pollLoopAbort && resolveToken()) {
              ensurePollingLoop();
            }
            return () => {
              inboundSubscribers.delete(handler);
            };
          },
          async listTargets() {
            const { peerId, chatType } = await resolveBinding();
            const label = ctx.t(chatType === "group" ? "target.group" : "target.private");
            return peerId ? [{ id: peerId, name: `${label} (${peerId})` }] : [];
          },
        };

        if (slot.isPrimary) {
          const page: PluginPageContribution = {
            id: TELEGRAM_PAGE_ID,
            pluginId: TELEGRAM_CHANNEL_ID,
            slot: UI_PAGE_CONTRIBUTION_POINT,
            scope: "global",
            title: "Telegram",
            get description() {
              return ctx.t("page.description");
            },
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
                  title: ctx.t("page.notice.noTokenTitle"),
                  message: ctx.t("page.notice.noTokenMessage"),
                });
              }

              blocks.push({
                type: "key-value",
                title: ctx.t("page.status.title"),
                entries: [
                  {
                    label: ctx.t("page.status.connectionLabel"),
                    value:
                      statusState.state === "connected"
                        ? ctx.t("page.status.connected")
                        : statusState.state === "error"
                          ? ctx.t("page.status.error", {
                              error: statusState.error ?? ctx.t("error.unknown"),
                            })
                          : ctx.t("page.status.disconnected"),
                  },
                  {
                    label: ctx.t("page.status.accountLabel"),
                    value:
                      statusState.account ??
                      ctx.t(hasToken ? "page.status.unverified" : "page.status.notConnected"),
                    mono: true,
                  },
                ],
              });

              const secondary = runtimes.find((r) => !r.slot.isPrimary);
              const secondaryActive = Boolean(secondary?.isActive());
              const secondaryHasToken = Boolean(secondary?.getToken());
              const secondaryStatus = secondary?.getStatus();
              const showSecondary =
                secondary !== undefined &&
                secondaryActive &&
                (secondaryHasToken || secondaryStatus?.state === "error");

              if (showSecondary && secondary && secondaryStatus) {
                blocks.push({
                  type: "key-value",
                  title: ctx.t("page.status.secondaryTitle", { name: secondary.slot.name }),
                  entries: [
                    {
                      label: ctx.t("page.status.connectionLabel"),
                      value:
                        secondaryStatus.state === "connected"
                          ? ctx.t("page.status.connected")
                          : secondaryStatus.state === "error"
                            ? ctx.t("page.status.error", {
                                error: secondaryStatus.error ?? ctx.t("error.unknown"),
                              })
                            : ctx.t("page.status.disconnected"),
                    },
                    {
                      label: ctx.t("page.status.accountLabel"),
                      value:
                        secondaryStatus.account ??
                        ctx.t(
                          secondaryHasToken
                            ? "page.status.unverified"
                            : "page.status.notConnected",
                        ),
                      mono: true,
                    },
                  ],
                });
              }

              blocks.push({
                type: "list",
                title: ctx.t("page.messages.title"),
                emptyMessage: ctx.t("page.messages.empty"),
                items: recent
                  .slice()
                  .reverse()
                  .map((m) => ({
                    id: m.id,
                    title: m.text,
                    subtitle:
                      m.direction === "inbound"
                        ? ctx.t("page.messages.from", {
                            sender: m.senderName ?? "Telegram",
                            target: m.target,
                          })
                        : ctx.t("page.messages.to", { target: m.target }),
                    badges: [
                      {
                        label: ctx.t(
                          m.direction === "inbound"
                            ? "page.messages.inbound"
                            : "page.messages.outbound",
                        ),
                        tone: m.direction === "inbound" ? "brand" : "success",
                      },
                    ],
                    meta: new Date(m.timestamp).toLocaleTimeString(),
                  })),
              });

              if (showSecondary && secondary) {
                const secondaryRecent = app.channels.listMessages({
                  channelId: secondary.slot.id,
                  limit: 30,
                });
                blocks.push({
                  type: "list",
                  title: ctx.t("page.messages.secondaryTitle", { name: secondary.slot.name }),
                  emptyMessage: ctx.t("page.messages.empty"),
                  items: secondaryRecent
                    .slice()
                    .reverse()
                    .map((m) => ({
                      id: m.id,
                      title: m.text,
                      subtitle:
                        m.direction === "inbound"
                          ? ctx.t("page.messages.from", {
                              sender: m.senderName ?? secondary.slot.name,
                              target: m.target,
                            })
                          : ctx.t("page.messages.to", { target: m.target }),
                      badges: [
                        {
                          label: ctx.t(
                            m.direction === "inbound"
                              ? "page.messages.inbound"
                              : "page.messages.outbound",
                          ),
                          tone: m.direction === "inbound" ? "brand" : "success",
                        },
                      ],
                      meta: new Date(m.timestamp).toLocaleTimeString(),
                    })),
                });
              }

              return {
                title: "Telegram",
                subtitle: statusState.account
                  ? ctx.t("page.subtitle.connected", { account: statusState.account })
                  : ctx.t("page.subtitle.default"),
                headerActions: [
                  {
                    id: "test-connection",
                    label: ctx.t("page.action.testConnection"),
                    icon: "globe",
                    variant: "default",
                    disabled: !hasToken,
                  },
                  {
                    id: "poll-now",
                    label: ctx.t("page.action.pollNow"),
                    icon: "refresh-cw",
                    variant: "default",
                    disabled: !hasToken,
                  },
                  ...(showSecondary && secondaryHasToken
                    ? [
                        {
                          id: "test-connection-2",
                          label: ctx.t("page.action.testSecondary", {
                            name: secondary!.slot.name,
                          }),
                          icon: "globe",
                          variant: "default" as const,
                        },
                        {
                          id: "poll-now-2",
                          label: ctx.t("page.action.pollSecondary", {
                            name: secondary!.slot.name,
                          }),
                          icon: "refresh-cw",
                          variant: "default" as const,
                        },
                      ]
                    : []),
                  {
                    id: "open-settings",
                    label: ctx.t("page.action.settings"),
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
                  navigate: { kind: "plugin-settings", pluginId: TELEGRAM_CHANNEL_ID },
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
              if (actionId === "test-connection-2" || actionId === "poll-now-2") {
                const secondary = runtimes.find((r) => !r.slot.isPrimary);
                if (!secondary) {
                  return {
                    ok: false,
                    message: ctx.t("page.action.secondaryNotFound"),
                    tone: "warning",
                  };
                }
                const res =
                  actionId === "test-connection-2"
                    ? await secondary.testConnection()
                    : await secondary.pollUpdates(0);
                return {
                  ok: res.ok,
                  message: res.message,
                  tone: res.ok ? "success" : "danger",
                };
              }
              if (actionId === "send") {
                const text = String(payload.text ?? "").trim();
                if (!text) {
                  return {
                    ok: false,
                    message: ctx.t("page.action.enterMessage"),
                    tone: "warning",
                  };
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
                    ? ctx.t("page.action.sent")
                    : (res.error ?? ctx.t("page.action.sendFailed")),
                  tone: res.ok ? "success" : "danger",
                };
              }
              return {
                ok: false,
                message: ctx.t("page.action.unknown", { actionId }),
                tone: "warning",
              };
            },
          };
          ctx.contribute(UI_PAGE_CONTRIBUTION_POINT, page);
        }

        const domain = slot.commandDomain;
        const testCmd: CommandDefinition = {
          id: `${domain}.test`,
          domain,
          action: "test",
          kind: "command",
          description: `Verify ${slot.name} Bot Token connectivity via getMe`,
          inputSchema: { type: "object", properties: {} },
          handler: () => testConnection(),
        };

        const pollCmd: CommandDefinition = {
          id: `${domain}.poll`,
          domain,
          action: "poll",
          kind: "command",
          description: `Pull pending inbound messages and button callbacks for ${slot.name} once`,
          inputSchema: { type: "object", properties: {} },
          handler: () => pollUpdates(0),
        };

        const setTokenCmd: CommandDefinition = {
          id: `${domain}.setToken`,
          domain,
          action: "setToken",
          kind: "command",
          description: `Store ${slot.name} Bot Token in the system keychain`,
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
            await Promise.all(runtimes.map((r) => r.waitReady()));
            const preConflict = await findDuplicateSlot(slot.id, raw);
            if (preConflict) {
              return {
                ok: false,
                message: duplicateTokenMessage(
                  (key, params) => ctx.t(key, params),
                  preConflict.name,
                  slot.name,
                ),
              };
            }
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
            // Synchronous re-check right before claiming the token prevents concurrent races.
            const conflict = findDuplicateSlotSync(slot.id, raw, me.id);
            if (conflict) {
              return {
                ok: false,
                message: duplicateTokenMessage(
                  (key, params) => ctx.t(key, params),
                  conflict.name,
                  slot.name,
                ),
              };
            }
            const prevToken = cachedSecretToken;
            const prevBotId = knownBotId ?? extractBotId(prevToken);
            cachedSecretToken = raw;
            try {
              if (app.secrets) {
                await app.secrets.set(slot.secretKey, raw);
              }
            } catch (err) {
              cachedSecretToken = prevToken;
              throw err;
            }
            if (prevToken !== raw) {
              latestMessageIdByChat.clear();
              recentCardPresses.clear();
            }
            if (prevBotId !== undefined && prevBotId !== me.id) {
              imageRefs.clear();
              clearAllTransientBuffers();
              clearRetryTimers();
              try {
                await app.storage.set(slot.offsetKey, 0);
              } catch {
                // Best-effort offset reset when switching to a different bot id.
              }
            } else if (prevBotId === undefined && prevToken !== raw) {
              imageRefs.clear();
              clearAllTransientBuffers();
              clearRetryTimers();
            }
            resetActiveBot();
            const entry = getOrCreateBot();
            const account = recordBotInfo(me);
            if (entry) {
              await syncBotProfile(entry.bot, entry.key);
            }
            updateStatus({ state: "connected", account });
            ensurePollingLoop();
            return {
              ok: true,
              account,
              message: ctx.t("status.connectedBot", { name: slot.name, account }),
            };
          },
        };

        const clearTokenCmd: CommandDefinition = {
          id: `${domain}.clearToken`,
          domain,
          action: "clearToken",
          kind: "command",
          description: `Remove the stored ${slot.name} Bot Token from the keychain`,
          inputSchema: { type: "object", properties: {} },
          handler: async () => {
            if (app.secrets) await app.secrets.delete(slot.secretKey);
            if (slot.migrateLegacy && slot.legacyMigratedKey) {
              try {
                await app.storage.set(slot.legacyMigratedKey, true);
              } catch {
                // Best-effort guard against legacy resurrection.
              }
              try {
                await legacySecretsService?.delete?.("telegram:botToken");
              } catch {
                // Best-effort cleanup of legacy shared keychain item.
              }
            }
            cachedSecretToken = "";
            resetActiveBot();
            latestMessageIdByChat.clear();
            recentCardPresses.clear();
            clearAllTransientBuffers();
            clearRetryTimers();
            imageRefs.clear();
            stopPollingLoop();
            updateStatus({ state: "disconnected", account: undefined, error: undefined });
            return { ok: true, configured: false };
          },
        };

        const tokenStatusCmd: CommandDefinition = {
          id: `${domain}.tokenStatus`,
          domain,
          action: "tokenStatus",
          kind: "query",
          description: `Report whether a ${slot.name} Bot Token is configured and the bot account`,
          inputSchema: { type: "object", properties: {} },
          handler: () => ({
            configured: Boolean(resolveToken()),
            state: statusState.state,
            ...(statusState.account ? { account: statusState.account } : {}),
            ...(statusState.error ? { error: statusState.error } : {}),
          }),
        };

        if (slot.isPrimary || ctx.config.enableSecondBot === true) {
          activateSlotContributions(false);
        }

        return {
          slot,
          waitReady: () => initialTokenReady,
          getToken: resolveToken,
          peekKeychainToken: readKeychainToken,
          getKnownBotId: () => knownBotId,
          isActive: () => slotRegistered,
          getStatus: () => statusState,
          testConnection,
          pollUpdates: (waitSeconds = 0) => pollUpdates(waitSeconds),
          onConfigChange(nextConfig) {
            latestConfig = nextConfig;
            const nextSettings = readSlotSettings(nextConfig);
            if (nextSettings.muted) {
              clearAllTransientBuffers();
            } else {
              if (nextSettings.contextSize === 0) {
                clearRecentContext();
              }
              if (
                nextSettings.debounceSeconds === 0 &&
                nextSettings.minIntervalSeconds === 0 &&
                pendingBatches.size > 0
              ) {
                flushAllPendingBatches();
              }
            }
            void (async () => {
              if (!slot.isPrimary) {
                const nextEnable = Boolean(nextConfig.enableSecondBot);
                const turnedOn = !prevEnableSecondBot && nextEnable;
                const turnedOff = prevEnableSecondBot && !nextEnable;
                prevEnableSecondBot = nextEnable;
                if (turnedOff) {
                  secondBotToggleTouched = true;
                  await persistSecondBotDisabled(true);
                  if (disposed) return;
                  deactivateSlotContributions();
                  return;
                }
                if (turnedOn) {
                  secondBotToggleTouched = true;
                  await persistSecondBotDisabled(false);
                  if (disposed) return;
                  await refreshSecretToken();
                  if (disposed) return;
                  activateSlotContributions(true);
                  await startActiveBotIfReady();
                  return;
                }
                if (!nextEnable && secondBotExplicitlyDisabled) {
                  return;
                }
                await refreshSecretToken();
                if (disposed) return;
                const token = resolveToken();
                const hasToken = Boolean(token);
                if (!nextEnable && !hasToken) {
                  if (slotRegistered) {
                    deactivateSlotContributions();
                  }
                  return;
                }
                if (!slotRegistered) {
                  activateSlotContributions(true);
                }
                await Promise.all(
                  runtimes.filter((r) => r.slot.isPrimary).map((r) => r.waitReady()),
                );
                if (disposed || !slotRegistered) return;
                if (hasToken) {
                  const conflict = findDuplicateSlotSync(slot.id, token, knownBotId);
                  if (conflict) {
                    stopPollingLoop();
                    updateStatus({
                      state: "error",
                      error: duplicateTokenMessage(
                        (key, params) => ctx.t(key, params),
                        conflict.name,
                        slot.name,
                      ),
                    });
                    return;
                  }
                }
                updateStatus({
                  ...statusState,
                  state: hasToken ? "connected" : "disconnected",
                  error: undefined,
                });
                ensurePollingLoop();
                return;
              }

              await refreshSecretToken();
              if (disposed) return;
              const hasToken = Boolean(resolveToken());
              updateStatus({
                ...statusState,
                state: hasToken ? "connected" : "disconnected",
                error: undefined,
              });
              ensurePollingLoop();
            })();
          },
          dispose() {
            stopPollingLoop();
            clearAllTransientBuffers();
            clearRetryTimers();
            imageRefs.clear();
            inboundSubscribers.clear();
            contributionUnsubs = [];
            slotRegistered = false;
          },
        };
      };

      for (const slot of TELEGRAM_CHANNEL_SLOTS) {
        runtimes.push(registerChannelRuntime(slot));
      }

      ctx.onConfig((nextConfig) => {
        for (const rt of runtimes) {
          rt.onConfigChange(nextConfig);
        }
      });

      ctx.onDispose(() => {
        disposed = true;
        for (const rt of runtimes) {
          rt.dispose();
        }
      });
    },
  });
}

export const telegramPlugin = createTelegramPlugin();
export default telegramPlugin;
