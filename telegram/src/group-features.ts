import {
  escapeHtml,
  markFileNames,
  renderMarkdownToReadablePlain,
  stripMiraDeepLinks,
  TELEGRAM_MESSAGE_LIMIT,
} from "./html-format.ts";

export const TELEGRAM_SAFE_CHUNK_SIZE = 3500;
export const TELEGRAM_CAPTION_LIMIT = 1024;
export const MAX_CONTEXT_SIZE = 50;
export const MAX_CONTEXT_ITEM_CHARS = 500;
export const MAX_CONTEXT_TOTAL_CHARS = 4000;
export const MAX_SENDER_NAME_CHARS = 128;
export const MAX_DEBOUNCE_SECONDS = 3600;
export const MAX_MIN_INTERVAL_SECONDS = 86400;
export const DEFAULT_MAX_BATCH_WAIT_MS = 30_000;
export const DEFAULT_MAX_BATCH_TEXT_CHARS = 8000;
export const MAX_OUTBOUND_IMAGES = 10;
export const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_IMAGES_TOTAL_BYTES = 20 * 1024 * 1024;

export interface InboundContextEntry {
  readonly messageId: string;
  readonly senderName: string;
  readonly text: string;
  readonly timestamp: number;
}

export interface TelegramOutboundChunk {
  /** Text sent without a parse mode; markdown is already reduced to readable text. */
  readonly plain: string;
  /** Rendered Telegram HTML when within Telegram's 4096-unit limit; omitted when too large. */
  readonly html?: string;
}

export interface OutboundImageInput {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly fileName?: string;
}

export interface ValidatedOutboundImage {
  readonly data: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  readonly fileName: string;
}

const FENCE_OPEN_RE = /^(`{3,})([\w+-]*)[ \t]*$/;
const FENCE_CLOSE_RE = /^(`{3,})[ \t]*$/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+•]|\d{1,3}[.)、])[ \t]+\S/;
const TELEGRAM_COMMAND_RE = /^\/[a-z][a-z0-9_]*(?:@[a-z0-9_]+)?(?:\s|$)/i;
const HTML_PARSE_ERROR_RE =
  /can't parse entities|can't find end tag|unsupported start tag|unexpected end tag|entity.*invalid|parse_mode/i;
const REPLY_NOT_FOUND_RE =
  /replied message not found|message to be replied not found|reply message not found/i;
const BARE_URL_RE = /(?<![="])(https?:\/\/[^\s<>"']+)/g;

const MIME_EXTENSIONS: Readonly<Record<ValidatedOutboundImage["mimeType"], string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Splits `text` at most `maxUnits` UTF-16 code units without breaking surrogate pairs. */
export function sliceByCodeUnitsSafe(text: string, maxUnits: number): [string, string] {
  const limit = Math.max(1, maxUnits);
  if (text.length <= limit) return [text, ""];
  let end = limit;
  // Do not cut between a high surrogate and its low surrogate.
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    end = Math.max(1, end - 1);
    if (end === 1 && limit === 1) end = Math.min(text.length, 2);
  }
  return [text.slice(0, end), text.slice(end)];
}

/** Truncates text by Unicode code points, appending `…` when cut (result stays within `maxChars`). */
export function truncateCodePoints(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  if (chars.length <= maxChars) return raw;
  if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function splitLongLine(line: string, budget: number): string[] {
  const safeBudget = Math.max(1, budget);
  const parts: string[] = [];
  let rest = line;
  while (rest.length > safeBudget) {
    const [headCandidate] = sliceByCodeUnitsSafe(rest, safeBudget);
    const spaceCut = headCandidate.lastIndexOf(" ");
    const useSpace = spaceCut > safeBudget * 0.5;
    const head = useSpace ? headCandidate.slice(0, spaceCut) : headCandidate;
    parts.push(head);
    rest = useSpace ? rest.slice(spaceCut + 1) : rest.slice(head.length);
  }
  parts.push(rest);
  return parts;
}

/**
 * Length of the code block or list item (with its indented lines) that starts at `start`;
 * 0 for any other line. Stops counting once the length is past `limit`.
 */
function blockLengthAt(lines: readonly string[], start: number, limit: number): number {
  const first = lines[start]!;
  const fence = FENCE_OPEN_RE.exec(first)?.[1];
  if (!fence && !LIST_ITEM_RE.test(first)) return 0;
  let length = first.length;
  for (let i = start + 1; i < lines.length && length <= limit; i++) {
    const line = lines[i]!;
    if (!fence && !/^[ \t]+\S/.test(line)) break;
    length += 1 + line.length;
    const close = fence ? FENCE_CLOSE_RE.exec(line)?.[1] : undefined;
    if (fence && close && close.length >= fence.length) break;
  }
  return length;
}

/**
 * Splits Markdown into chunks of at most `maxLength` UTF-16 code units. A code block or list
 * item that fits in one chunk is never cut. A longer code block is closed at the end of the
 * chunk and reopened with its original marker and language on the next one.
 */
export function chunkMarkdownForTelegram(
  markdown: string,
  maxLength = TELEGRAM_SAFE_CHUNK_SIZE,
): string[] {
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (!normalized) return [];
  const limit = Math.max(1, maxLength);
  const lines = normalized.split("\n");
  const chunks: string[] = [];

  let cur: string[] = [];
  let curLen = 0;
  let fence: { readonly marker: string; readonly lang: string } | null = null;
  // Tracks whether `cur` currently holds only a synthetic reopened fence header.
  let reopenedOnly = false;

  const closingOverhead = () => (fence ? 1 + fence.marker.length : 0);

  const flush = (reopen: boolean) => {
    if (cur.length === 0) return;
    if (reopenedOnly && cur.length === 1) {
      cur = [];
      curLen = 0;
      reopenedOnly = false;
      return;
    }
    let body = cur.join("\n");
    if (fence) body += `\n${fence.marker}`;
    if (body.trim()) chunks.push(body);
    if (reopen && fence) {
      const header = `${fence.marker}${fence.lang}`;
      cur = [header];
      curLen = header.length;
      reopenedOnly = true;
    } else {
      cur = [];
      curLen = 0;
      reopenedOnly = false;
    }
  };

  const pushLine = (line: string) => {
    const sep = cur.length > 0 ? 1 : 0;
    cur.push(line);
    curLen += sep + line.length;
    if (cur.length > 1) reopenedOnly = false;
  };

  for (const [index, rawLine] of lines.entries()) {
    if (!fence && cur.length > 0) {
      const block = blockLengthAt(lines, index, limit);
      if (block <= limit && curLen + 1 + block > limit) flush(false);
    }
    const activeFence: { readonly marker: string; readonly lang: string } | null = fence;
    const closeHit: RegExpExecArray | null = activeFence ? FENCE_CLOSE_RE.exec(rawLine) : null;
    const isClosingFence = Boolean(
      activeFence && closeHit && closeHit[1]!.length >= activeFence.marker.length,
    );
    const openHit: RegExpExecArray | null = !activeFence ? FENCE_OPEN_RE.exec(rawLine) : null;

    if (isClosingFence) {
      const sep = cur.length > 0 ? 1 : 0;
      // Avoid stranding a closing fence alone in a new chunk when it fits with the previous text.
      if (reopenedOnly && cur.length === 1) {
        cur = [];
        curLen = 0;
        reopenedOnly = false;
        fence = null;
        continue;
      }
      if (cur.length > 0 && curLen + sep + rawLine.length > limit) {
        flush(true);
        // Synthetic reopened header has no code lines; close the fence on the prior chunk only.
        cur = [];
        curLen = 0;
        reopenedOnly = false;
        fence = null;
        continue;
      }
      pushLine(rawLine);
      fence = null;
      reopenedOnly = false;
      continue;
    }

    const closeCost = openHit ? 1 + openHit[1]!.length : closingOverhead();
    const sep = cur.length > 0 ? 1 : 0;
    const needed = sep + rawLine.length + closeCost;

    if (cur.length > 0 && curLen + needed > limit) {
      flush(fence !== null);
    }

    if (openHit) {
      const openCost = 1 + openHit[1]!.length;
      if (rawLine.length + openCost <= limit) {
        pushLine(rawLine);
        fence = { marker: openHit[1]!, lang: openHit[2] ?? "" };
        reopenedOnly = false;
        continue;
      }
    }

    const activeOverhead = closingOverhead();
    const headerReserve = fence ? fence.marker.length + fence.lang.length + 1 : 0;
    const curSep = cur.length > 0 ? 1 : 0;
    if (curLen + curSep + rawLine.length + activeOverhead > limit) {
      const available = Math.max(
        1,
        cur.length > 0
          ? limit - curLen - curSep - activeOverhead
          : limit - headerReserve - activeOverhead,
      );
      const pieces = splitLongLine(
        rawLine,
        cur.length > 0 && available < Math.floor(limit / 2)
          ? Math.max(1, limit - headerReserve - activeOverhead)
          : available,
      );
      for (const piece of pieces) {
        const pSep = cur.length > 0 ? 1 : 0;
        if (cur.length > 0 && curLen + pSep + piece.length + closingOverhead() > limit) {
          flush(fence !== null);
        }
        pushLine(piece);
      }
      continue;
    }

    pushLine(rawLine);
  }

  flush(false);
  return chunks;
}

/** Splits plain text on line/word boundaries into UTF-16-safe chunks of at most `maxLength`. */
export function chunkPlainTextForTelegram(
  text: string,
  maxLength = TELEGRAM_SAFE_CHUNK_SIZE,
): string[] {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (!normalized) return [];
  const limit = Math.max(1, maxLength);
  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > limit) {
    const [window] = sliceByCodeUnitsSafe(rest, limit);
    const nl = window.lastIndexOf("\n");
    if (nl > limit * 0.5) {
      const part = window.slice(0, nl).trimEnd();
      if (part) chunks.push(part);
      rest = rest.slice(nl + 1);
      continue;
    }
    const sp = window.lastIndexOf(" ");
    if (sp > limit * 0.5) {
      const part = window.slice(0, sp).trimEnd();
      if (part) chunks.push(part);
      rest = rest.slice(sp + 1);
      continue;
    }
    chunks.push(window);
    rest = rest.slice(window.length);
  }
  const tail = rest.trimEnd();
  if (tail) chunks.push(tail);
  return chunks;
}

/** Escapes plain continuation chunks and linkifies bare http(s) URLs without bolding lines. */
export function renderPlainBodyToTelegramHtml(text: string): string {
  const escaped = escapeHtml(text);
  const linked = escaped.replace(BARE_URL_RE, (rawUrl) => {
    const realUrl = rawUrl
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll('"', "&quot;");
    return `<a href="${escapeHtml(realUrl).replaceAll('"', "&quot;")}">${rawUrl}</a>`;
  });
  return markFileNames(linked);
}

export function buildTelegramOutboundChunks(
  text: string,
  format: "plain" | "markdown" | undefined,
  renderMarkdown: (md: string) => string,
  renderPlainFirst: (plain: string) => string,
  maxLength = TELEGRAM_SAFE_CHUNK_SIZE,
): TelegramOutboundChunk[] {
  const cleaned = stripMiraDeepLinks(text).trim();
  if (!cleaned) return [];
  const safeMax = Math.min(Math.max(1, maxLength), TELEGRAM_MESSAGE_LIMIT);
  const plains =
    format === "markdown"
      ? chunkMarkdownForTelegram(cleaned, safeMax)
      : chunkPlainTextForTelegram(cleaned, safeMax);
  return plains.map((chunk, index) => {
    const markdown = format === "markdown";
    const plain = markdown ? renderMarkdownToReadablePlain(chunk) : chunk;
    const rendered = markdown
      ? renderMarkdown(chunk)
      : index === 0
        ? renderPlainFirst(chunk)
        : renderPlainBodyToTelegramHtml(chunk);
    return rendered.length <= TELEGRAM_MESSAGE_LIMIT
      ? { plain, html: rendered }
      : { plain };
  });
}

export function isTelegramHtmlParseError(detail: string): boolean {
  return HTML_PARSE_ERROR_RE.test(detail);
}

export function isTelegramReplyNotFoundError(detail: string): boolean {
  return REPLY_NOT_FOUND_RE.test(detail);
}

export function isTelegramCommandText(text: string): boolean {
  return TELEGRAM_COMMAND_RE.test(text.trim());
}

/** Topic isolation key for group context and batch buffers (`chatId:topicKey`). */
export function contextTopicKeyOf(msg: {
  readonly chat: { readonly is_forum?: boolean };
  readonly message_thread_id?: number;
  readonly is_topic_message?: boolean;
}): string {
  if (msg.chat.is_forum === true) {
    return msg.message_thread_id == null || msg.message_thread_id === 1
      ? "1"
      : String(msg.message_thread_id);
  }
  if (msg.is_topic_message === true && msg.message_thread_id != null) {
    return String(msg.message_thread_id);
  }
  return "main";
}

export function buildContextEntry(input: {
  readonly messageId: number;
  readonly senderName: string;
  readonly text: string;
  readonly hasImage: boolean;
  readonly timestamp: number;
}): InboundContextEntry | undefined {
  const body = [input.hasImage ? "[图片]" : "", input.text.trim()]
    .filter(Boolean)
    .join(" ");
  if (!body) return undefined;
  return {
    messageId: String(input.messageId),
    senderName: truncateCodePoints(input.senderName.trim() || "Unknown", MAX_SENDER_NAME_CHARS),
    text: truncateCodePoints(body, MAX_CONTEXT_ITEM_CHARS),
    timestamp: input.timestamp,
  };
}

/** Keeps the newest entries that fit both `maxCount` and `maxTotalChars` (oldest → newest). */
export function trimRecentContext(
  entries: readonly InboundContextEntry[],
  maxCount: number,
  maxTotalChars = MAX_CONTEXT_TOTAL_CHARS,
): InboundContextEntry[] {
  const countCap = Math.min(MAX_CONTEXT_SIZE, Math.max(0, maxCount));
  if (countCap === 0 || entries.length === 0) return [];
  const sliced = entries.slice(-countCap);
  const kept: InboundContextEntry[] = [];
  let total = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const entry = sliced[i]!;
    const len = Array.from(entry.text).length;
    if (kept.length > 0 && total + len > maxTotalChars) break;
    if (kept.length === 0 && len > maxTotalChars) {
      kept.push({ ...entry, text: truncateCodePoints(entry.text, maxTotalChars) });
      break;
    }
    kept.push(entry);
    total += len;
  }
  return kept.reverse();
}

export function mergeRecentContexts(
  groups: readonly (readonly InboundContextEntry[] | undefined)[],
  maxCount: number,
  maxTotalChars = MAX_CONTEXT_TOTAL_CHARS,
): InboundContextEntry[] {
  const seen = new Set<string>();
  const combined: InboundContextEntry[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const entry of group) {
      if (seen.has(entry.messageId)) continue;
      seen.add(entry.messageId);
      combined.push(entry);
    }
  }
  return trimRecentContext(combined, maxCount, maxTotalChars);
}

/** Sniffs JPEG, PNG, WebP, or GIF magic bytes for outbound images. */
export function detectOutboundImageMimeType(
  data: Uint8Array,
): ValidatedOutboundImage["mimeType"] | undefined {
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
  if (
    data.byteLength >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return "image/gif";
  }
  return undefined;
}

function normalizeDeclaredOutboundMime(raw: string): string {
  const cleaned = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return cleaned === "image/jpg" ? "image/jpeg" : cleaned;
}

export function sanitizeOutboundFileName(
  raw: string | undefined,
  index: number,
  mimeType: ValidatedOutboundImage["mimeType"],
): string {
  const fallback = `image-${index + 1}.${MIME_EXTENSIONS[mimeType]}`;
  if (typeof raw !== "string") return fallback;
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/["\\\r\n\0]/g, "_").trim();
  return cleaned || fallback;
}

export function validateOutboundImages(
  images: readonly OutboundImageInput[],
):
  | { readonly ok: true; readonly items: readonly ValidatedOutboundImage[] }
  | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(images) || images.length < 1 || images.length > MAX_OUTBOUND_IMAGES) {
    return {
      ok: false,
      error: `sendImages requires 1 to ${MAX_OUTBOUND_IMAGES} images`,
    };
  }
  const items: ValidatedOutboundImage[] = [];
  let totalBytes = 0;
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || typeof img !== "object") {
      return { ok: false, error: `Image at index ${i} must be an object with Uint8Array data` };
    }
    if (!(img.data instanceof Uint8Array)) {
      return {
        ok: false,
        error: `Image at index ${i} must provide Uint8Array bytes (paths and URLs are not accepted)`,
      };
    }
    if (img.data.byteLength === 0) {
      return { ok: false, error: `Image at index ${i} is empty` };
    }
    if (img.data.byteLength > MAX_OUTBOUND_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Image at index ${i} exceeds the ${MAX_OUTBOUND_IMAGE_BYTES} byte limit`,
      };
    }
    totalBytes += img.data.byteLength;
    if (totalBytes > MAX_OUTBOUND_IMAGES_TOTAL_BYTES) {
      return {
        ok: false,
        error: `Total image payload exceeds the ${MAX_OUTBOUND_IMAGES_TOTAL_BYTES} byte limit`,
      };
    }
    const detected = detectOutboundImageMimeType(img.data);
    if (!detected) {
      return {
        ok: false,
        error: `Image at index ${i} has unsupported or invalid file header (JPEG, PNG, WebP, GIF only)`,
      };
    }
    const declared =
      typeof img.mimeType === "string" ? normalizeDeclaredOutboundMime(img.mimeType) : "";
    if (!declared || declared !== detected) {
      return {
        ok: false,
        error: `Image at index ${i} mimeType "${declared || "missing"}" does not match detected "${detected}"`,
      };
    }
    items.push({
      data: img.data,
      mimeType: detected,
      fileName: sanitizeOutboundFileName(img.fileName, i, detected),
    });
  }
  return { ok: true, items };
}
