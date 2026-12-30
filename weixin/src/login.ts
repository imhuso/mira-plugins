// QR login state machine. No app-level credentials: scan, confirm, persist bot_token.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import en from "../locales/en.json";
import {
  type Credentials,
  DEFAULT_BASE_URL,
  RequestTimeout,
  WeixinClient,
  writeCredentials,
} from "./client.ts";
import { PlatformError, type RunMode } from "./types.ts";

export type LoginStep = "qr";

export type LoginState =
  | {
      readonly lid: string;
      readonly next: {
        readonly step: LoginStep;
        readonly qr: string;
        readonly hint: string;
        readonly status?: "waiting" | "scanned" | "refreshed";
      };
    }
  | {
      readonly done: {
        readonly accountDir: string;
        readonly existed: boolean;
        readonly credentials?: Credentials;
      };
    };

interface Pending {
  lid: string;
  root: string;
  client: WeixinClient;
  qrcode: string;
  qr: string;
  dir: string;
  controller: AbortController;
  busy?: Promise<LoginState>;
  cancelled: boolean;
}

interface QrResponse {
  qrcode?: string;
  qrcode_img_content?: string;
}

interface QrStatus {
  status?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
}

export type LoginTranslate = (
  key: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

const defaultLoginT: LoginTranslate = (key, params) => {
  const template = (en.messages as Readonly<Record<string, string>>)[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};

export interface LoginOptions {
  dataDir?: () => string;
  baseUrl?: string;
  mode?: RunMode;
  fetch?: typeof fetch;
  /**
   * When true, stores secrets via `onCredentials` callback instead of writing
   * plaintext `weixin.json` onto disk.
   */
  memoryOnlyCredentials?: boolean;
  onCredentials?: (credentials: Credentials) => Promise<void> | void;
  t?: LoginTranslate;
}

function resolveDefaultMode(): RunMode {
  return process.env.MIRA_WEIXIN_MODE === "readonly" ? "readonly" : "live";
}

/** One get_qrcode_status poll per submit; expiry transparently refreshes the QR code. */
export class WeixinLogin {
  readonly first: LoginStep = "qr";
  private readonly t: LoginTranslate;
  readonly guide: {
    readonly steps: {
      readonly qr: {
        readonly title: string;
        readonly input: "text";
        readonly hint: string;
      };
    };
  };
  private readonly pending = new Map<string, Pending>();
  private bound?: string;

  constructor(private readonly options: LoginOptions = {}) {
    const t = options.t ?? defaultLoginT;
    this.t = t;
    this.guide = {
      steps: {
        qr: {
          get title() {
            return t("login.qrTitle");
          },
          input: "text" as const,
          get hint() {
            return t("login.qrGuide");
          },
        },
      },
    };
  }

  bindDataDir(dataDir: string): void {
    this.bound = dataDir;
  }

  private root(): string {
    const base =
      this.bound ??
      this.options.dataDir?.() ??
      join(tmpdir(), "mira-weixin-login");
    const root = join(base, "accounts");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return root;
  }

  private next(
    p: Pending,
    hint: string,
    status: "waiting" | "scanned" | "refreshed" = "waiting",
  ): LoginState {
    return { lid: p.lid, next: { step: "qr", qr: p.qr, hint, status } };
  }

  async start(_input: Record<string, string> = {}): Promise<LoginState> {
    const root = this.root();
    const lid = crypto.randomUUID();
    const dir = join(root, `pending-${lid}`);
    mkdirSync(dir, { mode: 0o700 });
    const client = new WeixinClient({
      baseUrl: this.options.baseUrl ?? DEFAULT_BASE_URL,
      role: "login",
      mode: this.options.mode ?? resolveDefaultMode(),
      fetch: this.options.fetch,
    });
    const p: Pending = {
      lid,
      root,
      client,
      qrcode: "",
      qr: "",
      dir,
      controller: new AbortController(),
      cancelled: false,
    };
    try {
      await this.refresh(p);
      this.pending.set(lid, p);
      return this.next(p, this.guide.steps.qr.hint);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  private async refresh(p: Pending): Promise<void> {
    const result = await p.client.get<QrResponse>("/ilink/bot/get_bot_qrcode", {
      query: { bot_type: "3" },
      auth: false,
      signal: p.controller.signal,
    });
    if (!result.qrcode || !result.qrcode_img_content) {
      throw new PlatformError("other", this.t("login.noQr"));
    }
    p.qrcode = result.qrcode;
    p.qr = result.qrcode_img_content;
  }

  async submit(
    lid: string,
    step: LoginStep,
    _input: Record<string, string> = {},
  ): Promise<LoginState> {
    const p = this.pending.get(lid);
    if (!p || p.cancelled) {
      throw new PlatformError("code-expired", "Login expired");
    }
    if (step !== "qr") {
      throw new PlatformError("code-invalid", "Unexpected login step");
    }
    if (p.busy) {
      throw new PlatformError("forbidden", "Login step already in progress");
    }
    p.busy = (async (): Promise<LoginState> => {
      try {
        const result = await p.client.get<QrStatus>(
          "/ilink/bot/get_qrcode_status",
          {
            query: { qrcode: p.qrcode },
            auth: false,
            timeoutMs: 35_000,
            signal: p.controller.signal,
          },
        );
        if (p.cancelled) {
          throw new PlatformError("code-expired", "Login cancelled");
        }
        switch (result.status) {
          case "wait":
            return this.next(p, this.t("login.waiting"), "waiting");
          case "scaned":
          case "scanned":
            return this.next(p, this.t("login.scanned"), "scanned");
          case "expired":
            await this.refresh(p);
            return this.next(p, this.t("login.refreshed"), "refreshed");
          case "confirmed":
            return await this.complete(lid, p, result);
          default:
            throw new PlatformError(
              "other",
              this.t("login.unknownStatus", { status: String(result.status) }),
            );
        }
      } catch (error) {
        if (p.cancelled) {
          throw new PlatformError("code-expired", "Login cancelled");
        }
        if (error instanceof RequestTimeout) {
          return this.next(p, this.t("login.waiting"), "waiting");
        }
        throw error;
      }
    })();
    try {
      return await p.busy;
    } finally {
      p.busy = undefined;
    }
  }

  private async complete(
    lid: string,
    p: Pending,
    result: QrStatus,
  ): Promise<LoginState> {
    const token = result.bot_token;
    const botId = result.ilink_bot_id;
    const userId = result.ilink_user_id;
    if (!token || !botId || !userId) {
      throw new PlatformError("other", this.t("login.incompleteCredentials"));
    }
    const credentials: Credentials = {
      botId,
      userId,
      baseUrl: result.baseurl || p.client.baseUrl || DEFAULT_BASE_URL,
      token,
      savedAt: new Date().toISOString(),
    };
    p.cancelled = true;

    if (this.options.onCredentials) {
      await this.options.onCredentials(credentials);
    }

    if (this.options.memoryOnlyCredentials) {
      const dest = join(p.root, "keychain");
      mkdirSync(dest, { recursive: true, mode: 0o700 });
      for (const name of ["cursor", "contexts.json", "media-refs.json"]) {
        rmSync(join(dest, name), { force: true });
      }
      rmSync(p.dir, { recursive: true, force: true });
      this.pending.delete(lid);
      return { done: { accountDir: dest, existed: false, credentials } };
    }

    let dest = this.existing(p.root, botId);
    const existed = Boolean(dest);
    if (dest) {
      writeCredentials(dest, credentials);
      for (const name of ["cursor", "contexts.json", "media-refs.json"]) {
        rmSync(join(dest, name), { force: true });
      }
    } else {
      writeFileSync(
        join(p.dir, "channel.json"),
        JSON.stringify({ kind: "weixin" }),
        { mode: 0o600 },
      );
      writeCredentials(p.dir, credentials);
      dest = this.freeDir(p.root);
      renameSync(p.dir, dest);
    }
    rmSync(p.dir, { recursive: true, force: true });
    this.pending.delete(lid);
    return { done: { accountDir: dest, existed } };
  }

  private existing(root: string, botId: string): string | null {
    for (const name of readdirSync(root)) {
      if (!/^\d+$/.test(name)) continue;
      const dir = join(root, name);
      const file = join(dir, "weixin.json");
      if (!existsSync(file)) continue;
      try {
        const value: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (
          value &&
          typeof value === "object" &&
          "botId" in value &&
          value.botId === botId
        ) {
          return dir;
        }
      } catch {
        // Ignore unreadable account files.
      }
    }
    return null;
  }

  private freeDir(root: string): string {
    const used = new Set(
      readdirSync(root)
        .filter((name) => /^\d+$/.test(name))
        .map(Number),
    );
    let id = 1;
    while (used.has(id)) id++;
    return join(root, String(id));
  }

  async cancel(lid: string): Promise<void> {
    const p = this.pending.get(lid);
    if (!p) return;
    p.cancelled = true;
    p.controller.abort();
    try {
      await p.busy;
    } catch {
      // Cancellation still removes the pending directory.
    }
    this.pending.delete(lid);
    rmSync(p.dir, { recursive: true, force: true });
  }
}
