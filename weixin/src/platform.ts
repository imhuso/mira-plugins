// WeixinPlatform: one getupdates long-poll loop, context-token replies, CDN media. Bot identity only.
import en from "../locales/en.json";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Credentials,
  type GetUpdatesResponse,
  LONG_POLL_MS,
  RequestTimeout,
  WeixinClient,
  type WeixinMessage,
  newClientId,
  randomHex,
  readCredentials,
} from "./client.ts";
import {
  type MediaRef,
  fileItem,
  imageItem,
  mapMessage,
  splitText,
} from "./map.ts";
import {
  decodeAesKey,
  decryptEcb,
  encryptEcb,
  encryptedSize,
  downloadMedia,
  mediaKey,
  uploadMedia,
} from "./media.ts";
import {
  AbortError,
  type Bytes,
  type IdMap,
  type Logger,
  type Me,
  type PlatformEventMap,
  PlatformError,
  type PlatformMessage,
  type PlatformState,
  type ReadInfo,
  type RunMode,
  WEIXIN_CAPS,
  WRITE_METHODS,
  sleep,
} from "./types.ts";

export type PlatformTranslate = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const defaultPlatformT: PlatformTranslate = (key, params) => {
  const template = (en.messages as Readonly<Record<string, string>>)[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};

export interface WeixinPlatformContext {
  readonly accountDir: string;
  readonly mode: RunMode;
  readonly ids: IdMap;
  readonly log?: Logger;
  readonly credentials?: Credentials;
  readonly t?: PlatformTranslate;
}

export interface ContextEntry {
  contextToken: string;
  title: string;
  lastTs: number | null;
}

export interface PlatformDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

const CACHE_LIMIT = 5000;
/** Conservative proactive context_token validity window (24 hours in seconds). */
export const CONTEXT_TOKEN_MAX_AGE_SECONDS = 24 * 3600;

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, file);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function title(peer: string, t: PlatformTranslate): string {
  const local = peer.split("@")[0] || peer;
  return t("chat.userTitle", { suffix: local.slice(-6) });
}

export class WeixinPlatform {
  readonly kind = "weixin";
  readonly caps = WEIXIN_CAPS;
  private credentials?: Credentials;
  private client?: WeixinClient;
  private selfId = 0;
  private currentState: PlatformState = "offline";
  private sessionExpired = false;
  private closed = false;
  private readonly handlers = new Map<
    keyof PlatformEventMap,
    Set<(value: never) => void>
  >();
  private readonly abort = new AbortController();
  private poll?: Promise<void>;
  private cursor = "";
  private contexts: Record<string, ContextEntry> = {};
  private mediaRefs: Record<string, MediaRef> = {};
  private readonly sent = new Map<string, number>();
  private readonly cache = new Map<string, PlatformMessage>();
  private readonly tickets = new Map<
    string,
    { ticket: string; until: number }
  >();
  private longPollMs = LONG_POLL_MS;
  private loaded = false;
  private blockedUntil = 0;

  constructor(
    readonly mode: RunMode,
    private readonly context?: WeixinPlatformContext,
    private readonly deps: PlatformDeps = {},
  ) {
    if (mode === "readonly") {
      for (const method of WRITE_METHODS) {
        Object.defineProperty(this, method, {
          value: () =>
            Promise.reject(new PlatformError("forbidden", "readonly")),
        });
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get t(): PlatformTranslate {
    return this.context?.t ?? defaultPlatformT;
  }

  private get log(): Logger | undefined {
    return this.context?.log;
  }

  private setState(state: PlatformState): void {
    if (state === this.currentState) return;
    this.currentState = state;
    this.emit("state", { state });
  }

  on<K extends keyof PlatformEventMap>(
    event: K,
    handler: (value: PlatformEventMap[K]) => void,
  ): () => void {
    const set = this.handlers.get(event) ?? new Set<(value: never) => void>();
    set.add(handler as (value: never) => void);
    this.handlers.set(event, set);
    return () => {
      set.delete(handler as (value: never) => void);
    };
  }

  private emit<K extends keyof PlatformEventMap>(
    event: K,
    value: PlatformEventMap[K],
  ): void {
    if (this.closed) return;
    for (const handler of this.handlers.get(event) ?? []) {
      handler(value as never);
    }
  }

  state(): PlatformState {
    return this.currentState;
  }

  isReauthRequired(): boolean {
    return this.sessionExpired || this.now() < this.blockedUntil;
  }

  getContextEntry(peerId: string): ContextEntry | undefined {
    this.load();
    return this.contexts[peerId];
  }

  canPushToPeer(peerId: string): { readonly ok: boolean; readonly hint?: string } {
    if (this.isReauthRequired()) {
      return { ok: false, hint: this.t("status.sessionExpired") };
    }
    this.load();
    const entry = this.contexts[peerId];
    if (!entry?.contextToken) {
      return { ok: false, hint: this.t("push.sendMessageToResume") };
    }
    if (entry.lastTs !== null) {
      const nowSec = Math.floor(this.now() / 1000);
      if (nowSec - entry.lastTs > CONTEXT_TOKEN_MAX_AGE_SECONDS) {
        return { ok: false, hint: this.t("push.sendMessageToResume") };
      }
    }
    return { ok: true };
  }

  private file(name: string): string {
    if (!this.context) throw new PlatformError("other", "Missing WeChat account directory");
    mkdirSync(this.context.accountDir, { recursive: true, mode: 0o700 });
    return join(this.context.accountDir, name);
  }

  private load(): void {
    if (this.loaded || !this.context) return;
    this.loaded = true;
    const cursorFile = this.file("cursor");
    this.cursor = existsSync(cursorFile)
      ? readFileSync(cursorFile, "utf8").trim()
      : "";
    this.contexts = readJson<Record<string, ContextEntry>>(
      this.file("contexts.json"),
      {},
    );
    this.mediaRefs = readJson<Record<string, MediaRef>>(
      this.file("media-refs.json"),
      {},
    );
  }

  private ensure(): WeixinClient {
    if (this.closed) throw new PlatformError("other", "WeChat adapter is closed");
    if (this.client) return this.client;
    if (!this.context) throw new PlatformError("other", "Missing WeChat account directory");
    if (this.now() < this.blockedUntil) {
      throw new PlatformError("auth-invalid", this.t("status.sessionExpired"));
    }
    this.credentials ??=
      this.context.credentials ??
      readCredentials(this.context.accountDir) ??
      undefined;
    if (!this.credentials) {
      throw new PlatformError("auth-invalid", this.t("error.notLoggedIn"));
    }
    this.load();
    this.selfId = this.context.ids.toInt("bot", this.credentials.botId);
    this.client = new WeixinClient({
      baseUrl: this.credentials.baseUrl,
      token: this.credentials.token,
      mode: this.mode,
      role: "account",
      fetch: this.deps.fetch,
      log: this.log,
    });
    this.setState("connecting");
    this.poll = this.loop(this.abort.signal);
    return this.client;
  }

  async me(): Promise<Me> {
    this.ensure();
    const credentials = this.credentials!;
    return {
      id: this.selfId,
      name: this.t("chat.botName"),
      username: credentials.botId,
      phone: "",
    };
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const result = await this.client!.post<GetUpdatesResponse>(
          "/ilink/bot/getupdates",
          { get_updates_buf: this.cursor },
          { signal, timeoutMs: this.longPollMs },
        );
        backoff = 1000;
        if (result.longpolling_timeout_ms && result.longpolling_timeout_ms > 0) {
          this.longPollMs = result.longpolling_timeout_ms + 5000;
        }
        const messages = result.msgs ?? [];
        // Persist whole batch to disk before advancing cursor so messages are never silently lost.
        if (messages.length) {
          this.persistInbox(messages);
          if (result.get_updates_buf && result.get_updates_buf !== this.cursor) {
            this.cursor = result.get_updates_buf;
            writeFileSync(this.file("cursor"), this.cursor, { mode: 0o600 });
          }
          for (const raw of messages) {
            try {
              this.handle(raw);
              this.markInbox(raw.seq, "done");
            } catch (error) {
              this.log?.error?.("Failed to map WeChat message", {
                error: errorText(error),
                seq: raw.seq,
              });
              this.markInbox(raw.seq, "failed");
            }
          }
        } else if (
          result.get_updates_buf &&
          result.get_updates_buf !== this.cursor
        ) {
          this.cursor = result.get_updates_buf;
          writeFileSync(this.file("cursor"), this.cursor, { mode: 0o600 });
        }
        if (messages.length) this.persistContexts();
        this.sessionExpired = false;
        this.setState("online");
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RequestTimeout) continue;
        if (error instanceof AbortError) return;
        if (error instanceof PlatformError && error.code === "auth-invalid") {
          this.expire();
          return;
        }
        this.setState("connecting");
        this.log?.warn?.("WeChat long poll failed; backing off", {
          error: errorText(error),
          backoffMs: backoff,
        });
        try {
          await sleep(backoff, signal);
        } catch {
          return;
        }
        backoff = Math.min(30_000, backoff * 2);
      }
    }
  }

  private handle(raw: WeixinMessage): void {
    if (!this.context) return;
    // iLink only delivers the scanner's own messages; enforce it so nothing else can reach the assistant.
    if (
      raw.message_type !== 2 &&
      this.credentials &&
      raw.from_user_id !== this.credentials.userId
    ) {
      return;
    }
    const mapped = mapMessage({
      raw,
      ids: this.context.ids,
      selfId: this.selfId,
      sent: this.sent,
      now: this.now(),
      botName: this.t("chat.botName"),
      peerName: this.t("chat.peerName"),
    });
    const message = mapped.message;
    const peer = (message.out ? raw.to_user_id : raw.from_user_id) ?? "";
    if (peer) {
      const old = this.contexts[peer];
      this.contexts[peer] = {
        contextToken: raw.context_token || old?.contextToken || "",
        title: old?.title ?? title(peer, this.t),
        lastTs: Math.max(old?.lastTs ?? 0, message.ts) || null,
      };
    }
    if (!message.out && message.kind === "voice" && !message.text) {
      if (this.mode !== "readonly") {
        void this.sendText(message.chatId, this.t("message.voiceNoText"), {
          signal: this.abort.signal,
        }).catch((error) =>
          this.log?.warn?.("Failed to send WeChat voice fallback hint", {
            error: errorText(error),
          }),
        );
      }
      return;
    }
    if (mapped.media) {
      this.mediaRefs[`${message.chatId}:${message.id}`] = mapped.media;
    }
    this.cache.set(`${message.chatId}:${message.id}`, message);
    if (this.cache.size > CACHE_LIMIT) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    this.emit("message", message);
  }

  private persistContexts(): void {
    writeJson(this.file("contexts.json"), this.contexts);
    writeJson(this.file("media-refs.json"), this.mediaRefs);
  }

  private inboxFile(seq: unknown): string {
    return join(this.file("inbox"), `${String(seq)}.json`);
  }

  private persistInbox(messages: WeixinMessage[]): void {
    mkdirSync(this.file("inbox"), { recursive: true, mode: 0o700 });
    for (const raw of messages) {
      writeJson(this.inboxFile(raw.seq), {
        seq: String(raw.seq),
        rawDigest: createHash("sha256")
          .update(JSON.stringify(raw))
          .digest("hex"),
        receivedAt: new Date(this.now()).toISOString(),
        state: "pending",
      });
    }
  }

  private markInbox(seq: unknown, state: "done" | "failed"): void {
    const path = this.inboxFile(seq);
    writeJson(path, {
      ...readJson<Record<string, unknown>>(path, {}),
      seq: String(seq),
      state,
    });
  }

  private expire(): void {
    this.sessionExpired = true;
    this.cursor = "";
    rmSync(this.file("cursor"), { force: true });
    this.contexts = {};
    writeJson(this.file("contexts.json"), this.contexts);
    this.blockedUntil = this.now() + 3_600_000;
    this.setState("error");
    this.log?.error?.("WeChat session expired; QR code re-login required");
  }

  async syncDialogs(): Promise<number> {
    this.ensure();
    if (!this.context) return 0;
    let count = 0;
    for (const [peer, entry] of Object.entries(this.contexts)) {
      const chatId = this.context.ids.toInt("user", peer);
      this.emit("dialog", {
        chatId,
        title: entry.title,
        kind: "user",
        isGroup: false,
        archived: false,
        canSend: true,
        readOutboxMaxId: 0,
        lastTs: entry.lastTs,
        topMessageId: null,
      });
      count++;
    }
    return count;
  }

  async *history(
    _cid: number,
    _options: { limit: number },
  ): AsyncIterable<PlatformMessage> {}

  recent(cid: number, n: number): AsyncIterable<PlatformMessage> {
    return this.history(cid, { limit: n });
  }

  async getMessages(
    cid: number,
    ids: number[],
  ): Promise<(PlatformMessage | null)[]> {
    return ids.map((id) => this.cache.get(`${cid}:${id}`) ?? null);
  }

  private peer(cid: number): string {
    const raw = this.context?.ids.toRaw("user", cid);
    if (!raw) {
      throw new PlatformError(
        "forbidden",
        this.t("error.noContextToken"),
      );
    }
    return raw;
  }

  private token(peer: string): string {
    const entry = this.contexts[peer];
    if (!entry?.contextToken) {
      throw new PlatformError(
        "forbidden",
        this.t("error.noContextToken"),
      );
    }
    if (entry.lastTs !== null) {
      const nowSec = Math.floor(this.now() / 1000);
      if (nowSec - entry.lastTs > CONTEXT_TOKEN_MAX_AGE_SECONDS) {
        throw new PlatformError(
          "forbidden",
          this.t("error.contextTokenExpired"),
        );
      }
    }
    return entry.contextToken;
  }

  private sentMessage(
    cid: number,
    id: number,
    text: string,
    kind: PlatformMessage["kind"] = "text",
  ): PlatformMessage {
    const message: PlatformMessage = {
      chatId: cid,
      id,
      ts: Math.floor(this.now() / 1000),
      out: true,
      sender: this.t("chat.botName"),
      senderId: this.selfId,
      kind,
      text,
      replyTo: null,
      mentioned: true,
      edited: null,
      origin: "self-rpc",
    };
    this.cache.set(`${cid}:${id}`, message);
    if (this.cache.size > CACHE_LIMIT) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    this.emit("message", message);
    return message;
  }

  private rememberSent(clientId: string, id: number): void {
    this.sent.set(clientId, id);
    if (this.sent.size > CACHE_LIMIT) {
      this.sent.delete(this.sent.keys().next().value!);
    }
  }

  private async send(
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    try {
      await this.client!.post(
        "/ilink/bot/sendmessage",
        {
          msg: {
            from_user_id: "",
            message_type: 2,
            message_state: 2,
            ...body,
          },
        },
        { signal },
      );
    } catch (error) {
      if (error instanceof PlatformError && error.code === "auth-invalid") {
        this.expire();
      }
      throw error;
    }
  }

  async sendTextToPeer(
    peerId: string,
    text: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<PlatformMessage> {
    if (!this.context) throw new PlatformError("other", "Missing WeChat context");
    const cid = this.context.ids.toInt("user", peerId);
    return this.sendText(cid, text, { signal });
  }

  async sendText(
    cid: number,
    text: string,
    options: { replyTo?: number; signal: AbortSignal },
  ): Promise<PlatformMessage> {
    this.ensure();
    const peer = this.peer(cid);
    const contextToken = this.token(peer);
    const chunks = splitText(text);
    if (!chunks.length) throw new PlatformError("other", this.t("error.emptyMessage"));
    let last: PlatformMessage | undefined;
    for (const chunk of chunks) {
      options.signal.throwIfAborted();
      const clientId = newClientId();
      const id = this.context!.ids.toInt("send", clientId);
      await this.send(
        {
          to_user_id: peer,
          client_id: clientId,
          context_token: contextToken,
          item_list: [{ type: 1, text_item: { text: chunk } }],
        },
        options.signal,
      );
      this.rememberSent(clientId, id);
      last = this.sentMessage(cid, id, chunk);
    }
    return last!;
  }

  async sendExpression(
    _cid: number,
    _ref: string,
    _o: { signal: AbortSignal },
  ): Promise<PlatformMessage> {
    throw new PlatformError("forbidden", this.t("error.stickersUnsupported"));
  }

  async sendPhoto(
    cid: number,
    file: { name: string; bytes: Bytes },
    options: { caption?: string; replyTo?: number; signal: AbortSignal },
  ): Promise<PlatformMessage> {
    const client = this.ensure();
    const peer = this.peer(cid);
    const contextToken = this.token(peer);
    const caption = options.caption?.trim() ?? "";
    if (caption) await this.sendText(cid, caption, { signal: options.signal });
    options.signal.throwIfAborted();
    const aeskey = randomHex(16);
    const filekey = randomHex(16);
    const rawSize = file.bytes.length;
    const upload = await client.post<{ upload_param?: string }>(
      "/ilink/bot/getuploadurl",
      {
        filekey,
        media_type: 1,
        to_user_id: peer,
        rawsize: rawSize,
        rawfilemd5: createHash("md5").update(file.bytes).digest("hex"),
        filesize: encryptedSize(rawSize),
        no_need_thumb: true,
        aeskey,
      },
      { signal: options.signal },
    );
    if (!upload.upload_param) {
      throw new PlatformError("other", "getuploadurl did not return upload_param");
    }
    const key = decodeAesKey(aeskey);
    if (!key) throw new PlatformError("other", "Invalid WeChat upload AES key");
    const ciphertext = encryptEcb(file.bytes, key);
    const encryptedParam = await uploadMedia({
      fetch: client.fetchImpl,
      param: upload.upload_param,
      filekey,
      ciphertext,
      signal: options.signal,
    });
    const clientId = newClientId();
    const id = this.context!.ids.toInt("send", clientId);
    await this.send(
      {
        to_user_id: peer,
        client_id: clientId,
        context_token: contextToken,
        item_list: [imageItem(encryptedParam, aeskey, ciphertext.length)],
      },
      options.signal,
    );
    this.rememberSent(clientId, id);
    return this.sentMessage(cid, id, "", "photo");
  }

  async sendFile(
    cid: number,
    file: {
      name: string;
      mimeType: string;
      bytes: Bytes;
      kind: "audio" | "document";
    },
    options: { caption?: string; replyTo?: number; signal: AbortSignal },
  ): Promise<PlatformMessage> {
    const client = this.ensure();
    const peer = this.peer(cid);
    const contextToken = this.token(peer);
    const caption = options.caption?.trim() ?? "";
    if (caption) await this.sendText(cid, caption, { signal: options.signal });
    options.signal.throwIfAborted();
    const aeskey = randomHex(16);
    const filekey = randomHex(16);
    const rawSize = file.bytes.length;
    const upload = await client.post<{ upload_param?: string }>(
      "/ilink/bot/getuploadurl",
      {
        filekey,
        media_type: 3,
        to_user_id: peer,
        rawsize: rawSize,
        rawfilemd5: createHash("md5").update(file.bytes).digest("hex"),
        filesize: encryptedSize(rawSize),
        no_need_thumb: true,
        aeskey,
      },
      { signal: options.signal },
    );
    if (!upload.upload_param) {
      throw new PlatformError("other", "getuploadurl did not return upload_param");
    }
    const key = decodeAesKey(aeskey);
    if (!key) throw new PlatformError("other", "Invalid WeChat upload AES key");
    const ciphertext = encryptEcb(file.bytes, key);
    const encryptedParam = await uploadMedia({
      fetch: client.fetchImpl,
      param: upload.upload_param,
      filekey,
      ciphertext,
      signal: options.signal,
    });
    const clientId = newClientId();
    const id = this.context!.ids.toInt("send", clientId);
    await this.send(
      {
        to_user_id: peer,
        client_id: clientId,
        context_token: contextToken,
        item_list: [fileItem(encryptedParam, aeskey, file.name, rawSize)],
      },
      options.signal,
    );
    this.rememberSent(clientId, id);
    return this.sentMessage(cid, id, "", "media");
  }

  async react(
    _cid: number,
    _mid: number,
    _emoji: string | null,
    _o: { signal: AbortSignal },
  ): Promise<void> {
    throw new PlatformError("forbidden", this.t("error.reactionsUnsupported"));
  }

  async markRead(_cid: number, _o: { signal: AbortSignal }): Promise<void> {
    throw new PlatformError("forbidden", this.t("error.readReceiptsUnsupported"));
  }

  async pulseTyping(peerId: string): Promise<void> {
    if (this.mode === "readonly") return;
    const client = this.ensure();
    const contextToken = this.token(peerId);
    const signal = AbortSignal.timeout(5000);
    const ticket = await this.typingTicket(peerId, contextToken, signal);
    await client.post(
      "/ilink/bot/sendtyping",
      { ilink_user_id: peerId, status: 1, typing_ticket: ticket },
      { signal },
    );
  }

  async withTyping<T>(
    cid: number,
    fn: (signal: AbortSignal) => Promise<T>,
    options: { signal: AbortSignal },
  ): Promise<T> {
    const client = this.ensure();
    const peer = this.peer(cid);
    const contextToken = this.token(peer);
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    const typing = async (status: 1 | 2, signal: AbortSignal) => {
      const ticket = await this.typingTicket(peer, contextToken, signal);
      await client.post(
        "/ilink/bot/sendtyping",
        { ilink_user_id: peer, status, typing_ticket: ticket },
        { signal },
      );
    };
    let loop: Promise<void> | undefined;
    try {
      await typing(1, controller.signal);
      loop = (async () => {
        while (!controller.signal.aborted) {
          await sleep(5000, controller.signal);
          await typing(1, controller.signal);
        }
      })();
      void loop.catch(abort);
      return await fn(controller.signal);
    } finally {
      controller.abort();
      options.signal.removeEventListener("abort", abort);
      try {
        await loop;
      } catch (error) {
        if (!(error instanceof AbortError)) {
          this.log?.warn?.("WeChat typing indicator refresh failed", {
            error: errorText(error),
          });
        }
      }
      try {
        await typing(2, new AbortController().signal);
      } catch {
        // best-effort cancel
      }
    }
  }

  private async typingTicket(
    peer: string,
    contextToken: string,
    signal: AbortSignal,
  ): Promise<string> {
    const cached = this.tickets.get(peer);
    if (cached && cached.until > this.now()) return cached.ticket;
    const result = await this.client!.post<{ typing_ticket?: string }>(
      "/ilink/bot/getconfig",
      { context_token: contextToken, ilink_user_id: peer },
      { signal },
    );
    if (!result.typing_ticket) {
      throw new PlatformError("other", "getconfig did not return typing_ticket");
    }
    this.tickets.set(peer, {
      ticket: result.typing_ticket,
      until: this.now() + 24 * 3600_000,
    });
    return result.typing_ticket;
  }

  async edit(_cid: number, _mid: number, _text: string): Promise<void> {
    throw new PlatformError("forbidden", this.t("error.editUnsupported"));
  }

  async logOut(): Promise<void> {
    for (const name of [
      "weixin.json",
      "cursor",
      "contexts.json",
      "media-refs.json",
    ]) {
      rmSync(this.file(name), { force: true });
    }
    this.contexts = {};
    this.mediaRefs = {};
    await this.close();
  }

  async readers(_cid: number, _mid: number): Promise<ReadInfo> {
    return { why: this.t("status.noReadReceipts") };
  }

  async media(cid: number, mid: number, _kind: string): Promise<Bytes | null> {
    const ref = this.mediaRefs[`${cid}:${mid}`];
    if (!ref?.media.encrypt_query_param) return null;
    const client = this.ensure();
    const ciphertext = await downloadMedia({
      fetch: client.fetchImpl,
      param: ref.media.encrypt_query_param,
    });
    const key = mediaKey(ref.media, ref.imageKey);
    return key ? new Uint8Array(decryptEcb(ciphertext, key)) : ciphertext;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    await this.poll?.catch(() => {});
    this.currentState = "offline";
    this.handlers.clear();
  }
}
