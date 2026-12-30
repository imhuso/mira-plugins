// WeixinMessage -> PlatformMessage. No history/quote/edit semantics: private chats only.
import en from "../locales/en.json";
import type { CdnMedia, MessageItem, WeixinMessage } from "./client.ts";
import type { IdMap, PlatformMessage } from "./types.ts";

export interface MediaRef {
  kind: "photo" | "voice" | "video" | "media";
  media: CdnMedia;
  imageKey?: string;
}

export interface MappedMessage {
  message: PlatformMessage;
  media?: MediaRef;
}

function messageId(
  ids: IdMap,
  raw: number | string | undefined,
  fallback: string,
): number {
  return ids.toInt("msg", raw === undefined ? fallback : String(raw));
}

function imageRef(item: MessageItem): MediaRef | undefined {
  const image = item.image_item;
  if (image?.media?.encrypt_query_param) {
    return { kind: "photo", media: image.media, imageKey: image.aeskey };
  }
  const voice = item.voice_item;
  if (voice?.media?.encrypt_query_param) {
    return { kind: "voice", media: voice.media };
  }
  const video = item.video_item;
  if (video?.media?.encrypt_query_param) {
    return { kind: "video", media: video.media };
  }
  const file = item.file_item;
  if (file?.media?.encrypt_query_param) {
    return { kind: "media", media: file.media };
  }
  return undefined;
}

function itemText(item: MessageItem): string {
  if (item.type === 1) return item.text_item?.text ?? "";
  if (item.type === 3) return item.voice_item?.text ?? "";
  return "";
}

/** `sent` maps client ids for messages this process sent, so the BOT echo reuses their ids instead of duplicating rows. */
export function mapMessage(input: {
  raw: WeixinMessage;
  ids: IdMap;
  selfId: number;
  sent: ReadonlyMap<string, number>;
  now?: number;
  botName?: string;
  peerName?: string;
}): MappedMessage {
  const { raw, ids, selfId, sent } = input;
  const out = raw.message_type === 2;
  const peer = (out ? raw.to_user_id : raw.from_user_id) ?? "";
  const chatId = ids.toInt("user", peer || raw.session_id || "unknown");
  const clientId = raw.client_id ?? "";
  const id =
    out && clientId && sent.has(clientId)
      ? sent.get(clientId)!
      : messageId(
          ids,
          raw.message_id,
          `${raw.session_id ?? peer}:${raw.seq ?? ""}:${raw.create_time_ms ?? ""}`,
        );
  const ts = raw.create_time_ms
    ? Math.floor(raw.create_time_ms / 1000)
    : Math.floor((input.now ?? Date.now()) / 1000);
  const items = raw.item_list ?? [];
  const text = items.map(itemText).join("").trim();
  let kind: PlatformMessage["kind"] = "text";
  let media: MediaRef | undefined;
  for (const item of items) {
    const ref = imageRef(item);
    if (!ref) continue;
    media = ref;
    kind = ref.kind;
    break;
  }
  return {
    message: {
      chatId,
      id,
      ts,
      out,
      sender: out
        ? (input.botName ?? en.messages["chat.botName"])
        : (input.peerName ?? en.messages["chat.peerName"]),
      senderId: out ? selfId : chatId,
      kind,
      text,
      replyTo: null,
      ...(items.some((item) => item.ref_msg !== undefined) ? { quoted: true } : {}),
      mentioned: true,
      edited: null,
      origin: out && clientId && sent.has(clientId) ? "self-rpc" : "other",
    },
    ...(media ? { media } : {}),
  };
}

/** Split at 2000 Unicode characters, preferring paragraph, line, then space boundaries. */
export function splitText(text: string, limit = 2000): string[] {
  const chunks: string[] = [];
  let rest = Array.from(text);
  while (rest.length > limit) {
    const window = rest.slice(0, limit).join("");
    let cut = -1;
    let keep = 0;
    for (const boundary of ["\n\n", "\n", " "]) {
      const index = window.lastIndexOf(boundary);
      if (index > 0) {
        cut = index;
        keep = boundary.length;
        break;
      }
    }
    if (cut < 0) {
      chunks.push(window);
      rest = rest.slice(limit);
      continue;
    }
    const chunk = Array.from(window.slice(0, cut)).join("").trimEnd();
    if (chunk) chunks.push(chunk);
    rest = rest.slice(Array.from(window.slice(0, cut + keep)).length);
  }
  const tail = rest.join("").trim();
  if (tail.length) chunks.push(tail);
  return chunks;
}

/** Image item for sendmessage after a CDN upload; the official client writes base64(hex) as aes_key. */
export function imageItem(
  encryptedParam: string,
  aeskeyHex: string,
  ciphertextSize: number,
): MessageItem {
  return {
    type: 2,
    image_item: {
      media: {
        encrypt_query_param: encryptedParam,
        aes_key: Buffer.from(aeskeyHex, "utf8").toString("base64"),
        encrypt_type: 1,
      },
      mid_size: ciphertextSize,
    },
  };
}

/** File attachment item; `len` is the plaintext size as a string, matching the official client's inbound items. */
export function fileItem(
  encryptedParam: string,
  aeskeyHex: string,
  fileName: string,
  rawSize: number,
): MessageItem {
  return {
    type: 4,
    file_item: {
      media: {
        encrypt_query_param: encryptedParam,
        aes_key: Buffer.from(aeskeyHex, "utf8").toString("base64"),
        encrypt_type: 1,
      },
      file_name: fileName,
      len: String(rawSize),
    },
  };
}
