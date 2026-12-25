export type PlatformErrorCode =
  | "auth-invalid"
  | "forbidden"
  | "code-expired"
  | "code-invalid"
  | "other";

export class PlatformError extends Error {
  readonly code: PlatformErrorCode;

  constructor(code: PlatformErrorCode, message: string) {
    super(message);
    this.name = "PlatformError";
    this.code = code;
  }
}

export class AbortError extends Error {
  constructor(message = "Aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export type RunMode = "live" | "readonly";

export type PlatformState = "offline" | "connecting" | "online" | "error";

export type Bytes = Uint8Array;

export interface IdMap {
  toInt(ns: string, raw: string): number;
  toRaw(ns: string, id: number): string | null;
}

export function createMemoryIdMap(): IdMap {
  const forward = new Map<string, number>();
  const reverse = new Map<number, string>();
  let next = 1;
  return {
    toInt(ns, raw) {
      const key = `${ns}:${raw}`;
      const found = forward.get(key);
      if (found !== undefined) return found;
      const id = next++;
      forward.set(key, id);
      reverse.set(id, key);
      return id;
    },
    toRaw(ns, id) {
      const key = reverse.get(id);
      return key?.startsWith(`${ns}:`) ? key.slice(ns.length + 1) : null;
    },
  };
}

export interface PlatformMessage {
  readonly chatId: number;
  readonly id: number;
  readonly ts: number;
  readonly out: boolean;
  readonly sender: string;
  readonly senderId: number;
  readonly kind: "text" | "photo" | "voice" | "video" | "media";
  readonly text: string;
  readonly replyTo: number | null;
  /** The message quotes another message (WeChat `ref_msg`); quoted text is never an owner instruction. */
  readonly quoted?: boolean;
  readonly mentioned: boolean;
  readonly edited: number | null;
  readonly origin: "self-rpc" | "other";
}

export interface DialogEvent {
  readonly chatId: number;
  readonly title: string;
  readonly kind: "user";
  readonly isGroup: boolean;
  readonly archived: boolean;
  readonly canSend: boolean;
  readonly readOutboxMaxId: number;
  readonly lastTs: number | null;
  readonly topMessageId: number | null;
}

export interface PlatformEventMap {
  state: { readonly state: PlatformState };
  message: PlatformMessage;
  dialog: DialogEvent;
}

export interface Me {
  readonly id: number;
  readonly name: string;
  readonly username: string;
  readonly phone: string;
}

export interface ReadInfo {
  readonly why: string;
}

export interface Logger {
  info?(msg: string, meta?: Record<string, unknown>): void;
  warn?(msg: string, meta?: Record<string, unknown>): void;
  error?(msg: string, meta?: Record<string, unknown>): void;
}

export const WRITE_METHODS = [
  "sendText",
  "sendPhoto",
  "sendFile",
  "sendExpression",
  "react",
  "markRead",
  "edit",
] as const;

export const WEIXIN_CAPS = {
  buttons: false,
  proactive: false,
  typing: true,
  edit: false,
  photos: true,
  filesMaxBytes: 50 * 1024 * 1024,
} as const;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new AbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
