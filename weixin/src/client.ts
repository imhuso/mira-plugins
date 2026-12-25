// iLink Bot HTTP/JSON transport. All protocol symbols stay inside plugins/weixin.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRequest, type WeixinRole } from "./guard.ts";
import { AbortError, type Logger, PlatformError, type RunMode } from "./types.ts";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com";
export const CHANNEL_VERSION = "1.0.0";
/** Local getupdates timeout; refreshed from `longpolling_timeout_ms` when the server sends it. */
export const LONG_POLL_MS = 40_000;

export interface CdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
}
export interface TextItem {
  text?: string;
}
export interface ImageItem {
  media?: CdnMedia;
  thumb_media?: CdnMedia;
  aeskey?: string;
  mid_size?: number;
  thumb_size?: number;
  thumb_width?: number;
  thumb_height?: number;
  hd_size?: number;
  url?: string;
}
export interface VoiceItem {
  media?: CdnMedia;
  encode_type?: number;
  playtime?: number;
  text?: string;
}
export interface FileItem {
  media?: CdnMedia;
  file_name?: string;
  len?: string;
  md5?: string;
}
export interface VideoItem {
  media?: CdnMedia;
  thumb_media?: CdnMedia;
  video_size?: number;
  play_length?: number;
  thumb_size?: number;
}
export interface RefMessage {
  title?: string;
  message_item?: MessageItem;
}
export interface MessageItem {
  type?: number;
  create_time_ms?: number;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
}
export interface WeixinMessage {
  seq?: number;
  message_id?: number | string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  delete_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
}
export interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
  msgs?: WeixinMessage[];
}
export interface Credentials {
  botId: string;
  userId: string;
  baseUrl: string;
  token: string;
  savedAt: string;
}

export class RequestTimeout extends Error {
  constructor() {
    super("request timed out");
    this.name = "RequestTimeout";
  }
}

export function credentialFile(dir: string): string {
  return join(dir, "weixin.json");
}

export function readCredentials(dir: string): Credentials | null {
  const file = credentialFile(dir);
  if (!existsSync(file)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    if (
      typeof v.botId !== "string" ||
      !v.botId ||
      typeof v.userId !== "string" ||
      typeof v.baseUrl !== "string" ||
      typeof v.token !== "string" ||
      !v.token
    ) {
      return null;
    }
    return {
      botId: v.botId,
      userId: v.userId,
      baseUrl: v.baseUrl,
      token: v.token,
      savedAt: typeof v.savedAt === "string" ? v.savedAt : "",
    };
  } catch {
    return null;
  }
}

/** Atomic 0600 write; the token is a password. */
export function writeCredentials(dir: string, credentials: Credentials): void {
  const file = credentialFile(dir);
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(credentials), { mode: 0o600 });
  renameSync(temp, file);
}

/** Random uint32 decimal, base64 encoded, regenerated per request. */
export function randomUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString(
    "base64",
  );
}

export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}

/** Globally unique client id for outgoing messages. */
export function newClientId(): string {
  return randomUUID();
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function apiFailure(body: Record<string, unknown>, status: number): PlatformError {
  const ret = Number(body.ret ?? 0);
  const errcode = Number(body.errcode ?? 0);
  if (ret === -14 || errcode === -14) {
    return new PlatformError("auth-invalid", "session expired");
  }
  const raw = typeof body.errmsg === "string" ? body.errmsg : `ret=${ret}`;
  return new PlatformError(
    "other",
    `${raw} (ret=${ret}, errcode=${errcode}, HTTP ${status})`,
  );
}

export interface ClientOptions {
  baseUrl?: string;
  token?: string;
  role?: WeixinRole;
  mode?: RunMode;
  fetch?: typeof fetch;
  log?: Logger;
}

export class WeixinClient {
  readonly baseUrl: string;
  readonly role: WeixinRole;
  readonly mode: RunMode;
  readonly fetchImpl: typeof fetch;
  readonly token?: string;
  readonly log?: Logger;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.token = options.token;
    this.role = options.role ?? "account";
    this.mode = options.mode ?? "readonly";
    this.fetchImpl = options.fetch ?? fetch;
    this.log = options.log;
  }

  private headers(auth: boolean): Record<string, string> {
    const headers: Record<string, string> = { "X-WECHAT-UIN": randomUin() };
    if (auth && this.token) {
      headers.AuthorizationType = "ilink_bot_token";
      headers.Authorization = `Bearer ${this.token}`;
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    options: {
      body?: unknown;
      query?: Record<string, string>;
      auth?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<Response> {
    if (this.mode === "readonly") {
      checkRequest({ method, path }, this.role);
    }
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, options.timeoutMs)
      : undefined;
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        method,
        signal: controller.signal,
        headers: this.headers(options.auth ?? method === "POST"),
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      });
      if (!response.ok && RETRYABLE_STATUS.has(response.status)) {
        throw new PlatformError("other", `HTTP ${response.status}`);
      }
      return response;
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      if (options.signal?.aborted) throw new AbortError();
      if (timedOut) throw new RequestTimeout();
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async get<T>(
    path: string,
    options: {
      query?: Record<string, string>;
      auth?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const response = await this.call("GET", path, options);
    return this.decode<T>(response, path);
  }

  async post<T>(
    path: string,
    body: Record<string, unknown> = {},
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    const response = await this.call("POST", path, {
      body: { base_info: { channel_version: CHANNEL_VERSION }, ...body },
      ...options,
    });
    return this.decode<T>(response, path);
  }

  private async decode<T>(response: Response, path: string): Promise<T> {
    const text = await response.text();
    let body: Record<string, unknown> = {};
    if (text) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new PlatformError(
          "other",
          `HTTP ${response.status}: non-JSON response from ${path}`,
        );
      }
    }
    if (
      body.success === false ||
      Number(body.ret ?? 0) !== 0 ||
      Number(body.errcode ?? 0) !== 0
    ) {
      throw apiFailure(body, response.status);
    }
    if (!response.ok) {
      throw new PlatformError("other", `HTTP ${response.status} from ${path}`);
    }
    return body as T;
  }
}
