import { expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCredentials } from "../src/client.ts";
import { WeixinPlatform } from "../src/platform.ts";
import {
  PlatformError,
  type PlatformMessage,
  WRITE_METHODS,
  createMemoryIdMap,
} from "../src/types.ts";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

test("readonly platform rejects every write without touching the transport", async () => {
  const platform = new WeixinPlatform("readonly") as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const method of WRITE_METHODS) {
    await expect(platform[method]!(1, "x")).rejects.toBeInstanceOf(
      PlatformError,
    );
  }
});

test("long polling maps messages, stores context tokens and sends 2000-character chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mira-weixin-platform-"));
  const accountDir = join(dir, "accounts", "1");
  mkdirSync(accountDir, { recursive: true });
  writeCredentials(accountDir, {
    botId: "bot@im.bot",
    userId: "user@im.wechat",
    baseUrl: "https://example.test",
    token: "secret",
    savedAt: "",
  });
  const sends: Record<string, unknown>[] = [];
  let polls = 0;
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/getupdates")) {
      polls++;
      if (polls === 1) {
        return json({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: [
            {
              message_id: 41,
              message_type: 1,
              from_user_id: "user@im.wechat",
              to_user_id: "bot@im.bot",
              context_token: "ctx-1",
              create_time_ms: 1_700_000_000_000,
              item_list: [{ type: 1, text_item: { text: "在吗" } }],
            },
          ],
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }
    if (url.pathname.endsWith("/sendmessage")) {
      sends.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ ret: 0 });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch;

  const idMap = createMemoryIdMap();
  const context = {
    accountDir,
    mode: "live" as const,
    ids: idMap,
    log: { info() {}, warn() {}, error() {} },
  };
  const platform = new WeixinPlatform("live", context, {
    fetch: fetchImpl,
    now: () => 1_700_000_000_000,
  });
  const received = new Promise<PlatformMessage>((resolve) =>
    platform.on("message", (message) => {
      if (!message.out) resolve(message);
    }),
  );
  try {
    await platform.me();
    const message = await received;
    expect(message).toMatchObject({
      kind: "text",
      text: "在吗",
      out: false,
      origin: "other",
      sender: "Peer",
    });
    const long = `${"甲".repeat(2000)}\n${"乙".repeat(10)}`;
    const sent = await platform.sendText(message.chatId, long, {
      signal: new AbortController().signal,
    });
    expect(sends).toHaveLength(2);
    type SendBody = {
      msg: {
        context_token: string;
        message_type: number;
        item_list: { text_item: { text: string } }[];
      };
    };
    const bodies = sends.map((body) => body as SendBody);
    expect(bodies.map((body) => body.msg.item_list[0]!.text_item.text)).toEqual(
      ["甲".repeat(2000), "乙".repeat(10)],
    );
    for (const body of bodies) expect(body.msg.context_token).toBe("ctx-1");
    expect(sent.out).toBe(true);
    expect(sent.origin).toBe("self-rpc");
  } finally {
    await platform.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice without an iLink transcript gets one fallback reply and never reaches the assistant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mira-weixin-voice-"));
  const accountDir = join(dir, "accounts", "1");
  mkdirSync(accountDir, { recursive: true });
  writeCredentials(accountDir, {
    botId: "bot@im.bot",
    userId: "user@im.wechat",
    baseUrl: "https://example.test",
    token: "secret",
    savedAt: "",
  });
  let polls = 0;
  let received = 0;
  let resolveFallback!: (val: Record<string, unknown>) => void;
  const fallbackPromise = new Promise<Record<string, unknown>>((resolve) => {
    resolveFallback = resolve;
  });
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/getupdates")) {
      polls++;
      if (polls === 1) {
        return json({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: [
            {
              message_id: 42,
              message_type: 1,
              from_user_id: "user@im.wechat",
              to_user_id: "bot@im.bot",
              context_token: "ctx-1",
              create_time_ms: 1_700_000_000_000,
              item_list: [
                {
                  type: 3,
                  voice_item: { media: { encrypt_query_param: "voice" } },
                },
              ],
            },
          ],
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }
    if (url.pathname.endsWith("/sendmessage")) {
      resolveFallback(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      return json({ ret: 0 });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch;

  const platform = new WeixinPlatform(
    "live",
    {
      accountDir,
      mode: "live",
      ids: createMemoryIdMap(),
      log: { info() {}, warn() {}, error() {} },
    },
    { fetch: fetchImpl, now: () => 1_700_000_000_000 },
  );
  platform.on("message", () => {
    received++;
  });
  try {
    await platform.me();
    const body = (await fallbackPromise) as {
      msg: { context_token: string; item_list: { text_item: { text: string } }[] };
    };
    expect(body.msg.context_token).toBe("ctx-1");
    expect(body.msg.item_list[0]!.text_item.text).toBe(
      "This voice message could not be transcribed. Please send it again or type your message.",
    );
    expect(received).toBe(0);
  } finally {
    await platform.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ret=-14 session expiry marks platform as reauthRequired and context_token age check detects stale window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mira-weixin-expire-"));
  const accountDir = join(dir, "accounts", "1");
  mkdirSync(accountDir, { recursive: true });
  writeCredentials(accountDir, {
    botId: "bot@im.bot",
    userId: "user@im.wechat",
    baseUrl: "https://example.test",
    token: "secret",
    savedAt: "",
  });

  let currentTimeMs = 1_700_000_000_000;
  let triggerExpire = false;
  let polls = 0;

  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/getupdates")) {
      polls++;
      if (triggerExpire) {
        return json({ ret: -14, errmsg: "session expired" });
      }
      if (polls === 1) {
        return json({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: [
            {
              message_id: 50,
              message_type: 1,
              from_user_id: "user@im.wechat",
              to_user_id: "bot@im.bot",
              context_token: "ctx-fresh",
              create_time_ms: currentTimeMs,
              item_list: [{ type: 1, text_item: { text: "激活推送" } }],
            },
          ],
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch;

  const platform = new WeixinPlatform(
    "live",
    {
      accountDir,
      mode: "live",
      ids: createMemoryIdMap(),
    },
    { fetch: fetchImpl, now: () => currentTimeMs },
  );
  const msgReceived = new Promise<void>((resolve) =>
    platform.on("message", () => resolve()),
  );
  try {
    await platform.me();
    await msgReceived;
    expect(platform.canPushToPeer("user@im.wechat")).toEqual({ ok: true });

    // Advance fake clock by 25 hours -> proactive push should report unreachable with hint
    currentTimeMs += 25 * 3600 * 1000;
    const stale = platform.canPushToPeer("user@im.wechat");
    expect(stale.ok).toBe(false);
    expect(stale.hint).toContain("Send a message to the bot in WeChat to resume pushes.");
  } finally {
    await platform.close();
  }

  // Simulate -14 session expiry on startup poll
  triggerExpire = true;
  const expiredPlatform = new WeixinPlatform(
    "live",
    {
      accountDir,
      mode: "live",
      ids: createMemoryIdMap(),
    },
    { fetch: fetchImpl, now: () => currentTimeMs },
  );
  const errorState = new Promise<void>((resolve) =>
    expiredPlatform.on("state", ({ state }) => {
      if (state === "error") resolve();
    }),
  );
  try {
    await expiredPlatform.me();
    await errorState;
    expect(expiredPlatform.isReauthRequired()).toBe(true);
  } finally {
    await expiredPlatform.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
