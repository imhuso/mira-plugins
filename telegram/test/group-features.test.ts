import { createKernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  type ChannelInboundEvent,
  type ChannelInboundMessage,
  type ChannelProvider,
  type CommandDefinition,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chunkMarkdownForTelegram,
  detectOutboundImageMimeType,
  validateOutboundImages,
} from "../src/group-features.ts";
import { renderMarkdownToTelegramHtml, TELEGRAM_MESSAGE_LIMIT } from "../src/html-format.ts";
import {
  createTelegramPlugin,
  TELEGRAM_CHANNEL_ID,
  TELEGRAM_SECOND_CHANNEL_ID,
  telegramSettingsSchema,
  type InboundContextEntry,
  type OutboundImageInput,
  type SendImagesOptions,
  type TelegramChannelSendResult,
  type TelegramEditTextResult,
  type TelegramOutboundMessage,
  type TelegramPluginOptions,
} from "../src/index.ts";

const TOKEN_1 = "111:token_one_secret_XYZ";
const TOKEN_2 = "222:token_two_secret_ABC";
const GROUP_1 = "-100111";
const GROUP_2 = "-100222";

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const HTML_BYTES = new TextEncoder().encode("<html>nope</html>");

type ExtendedInboundText = Extract<ChannelInboundEvent, { kind: "text" }> & {
  addressed?: boolean;
  directTrigger?: boolean;
  recentContext?: readonly InboundContextEntry[];
  messageIds?: readonly string[];
  replyToMessageId?: string;
  replyToSenderIsSelf?: boolean;
  senderIsBot?: boolean;
  forwarded?: boolean;
};

type ExtendedProvider = Omit<
  ChannelProvider,
  "send" | "sendCard" | "editCard" | "sendTyping"
> & {
  send(message: TelegramOutboundMessage): Promise<TelegramChannelSendResult>;
  sendCard(
    target: string,
    card: Parameters<NonNullable<ChannelProvider["sendCard"]>>[1],
    options?: Parameters<NonNullable<ChannelProvider["sendCard"]>>[2],
  ): Promise<TelegramChannelSendResult>;
  editCard(
    target: string,
    messageRef: string,
    updatedText: string,
    options?: Parameters<NonNullable<ChannelProvider["editCard"]>>[3],
  ): Promise<{ readonly ok: boolean; readonly error?: string }>;
  sendTyping(
    target: string,
    options?: Parameters<NonNullable<ChannelProvider["sendTyping"]>>[1],
  ): Promise<void>;
  editText(
    target: string,
    messageId: string,
    text: string,
    options?: { readonly format?: "plain" | "markdown" },
  ): Promise<TelegramEditTextResult>;
  sendImages(
    target: string,
    images: readonly OutboundImageInput[],
    options?: SendImagesOptions,
  ): Promise<TelegramChannelSendResult>;
};

interface RecordedCall {
  readonly token: string;
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly files: Record<string, { readonly filename?: string; readonly bytes: Uint8Array }>;
}

function parseMultipart(
  bytes: Uint8Array,
  contentType: string,
): { fields: Record<string, string>; files: Record<string, { filename?: string; bytes: Uint8Array }> } {
  const bMatch = /boundary=([^;\s]+)/i.exec(contentType);
  if (!bMatch) return { fields: {}, files: {} };
  const boundary = bMatch[1]!.replace(/^"|"$/g, "");
  // Not TextDecoder("latin1"): that is windows-1252 and changes bytes 0x80-0x9f.
  const raw = Buffer.from(bytes).toString("latin1");
  const fields: Record<string, string> = {};
  const files: Record<string, { filename?: string; bytes: Uint8Array }> = {};
  const parts = raw.split(`--${boundary}`).slice(1);
  for (const part of parts) {
    if (part.startsWith("--")) break;
    const trimmed = part.startsWith("\r\n") ? part.slice(2) : part;
    const headerEnd = trimmed.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;
    const headerBlock = trimmed.slice(0, headerEnd);
    const bodyText = trimmed.slice(headerEnd + 4).replace(/\r\n$/, "");
    const nameMatch = /name="([^"]+)"/i.exec(headerBlock);
    if (!nameMatch) continue;
    const name = nameMatch[1]!;
    const fileMatch = /filename=(?:"([^"]*)"|([^\r\n;]+))/i.exec(headerBlock);
    if (fileMatch) {
      const out = new Uint8Array(bodyText.length);
      for (let i = 0; i < bodyText.length; i++) out[i] = bodyText.charCodeAt(i);
      files[name] = { filename: (fileMatch[1] ?? fileMatch[2] ?? "").trim(), bytes: out };
    } else {
      fields[name] = new TextDecoder("utf-8").decode(
        Uint8Array.from(bodyText, (ch) => ch.charCodeAt(0)),
      );
    }
  }
  return { fields, files };
}

interface MockBot {
  readonly id: number;
  readonly username: string;
  readonly firstName: string;
  updates: unknown[];
  nextMessageId: number;
  onMethod?: (
    method: string,
    body: Record<string, unknown>,
  ) => Response | undefined;
}

function json(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status === 200 ? { ok: true, result } : result),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function createHarness(options: {
  config?: Record<string, unknown>;
  storage?: Map<string, unknown>;
  bots?: Record<string, MockBot>;
  pluginOptions?: Partial<TelegramPluginOptions>;
} = {}) {
  const secrets = new Map<string, string>([
    ["botToken", TOKEN_1],
    ["botToken2", TOKEN_2],
  ]);
  const storage = options.storage ?? new Map<string, unknown>();
  const bindings: Record<string, unknown> = {
    telegram: {
      channelId: "telegram",
      peerId: GROUP_1,
      chatType: "supergroup",
      ownerSenderKeys: ["user:42"],
      activeTarget: { kind: "secretary" },
      boundAt: 1700000000000,
    },
    "telegram-2": {
      channelId: "telegram-2",
      peerId: GROUP_2,
      chatType: "supergroup",
      ownerSenderKeys: ["user:42"],
      activeTarget: { kind: "secretary" },
      boundAt: 1700000000000,
    },
  };
  const bots: Record<string, MockBot> = options.bots ?? {
    [TOKEN_1]: {
      id: 111,
      username: "mira_one_bot",
      firstName: "Mira One",
      updates: [],
      nextMessageId: 1000,
    },
    [TOKEN_2]: {
      id: 222,
      username: "mira_two_bot",
      firstName: "Mira Two",
      updates: [],
      nextMessageId: 2000,
    },
  };

  const calls: RecordedCall[] = [];
  const inboundRecords: ChannelInboundMessage[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const match = /\/bot([^/]+)\/([^/?#]+)/.exec(url);
    const token = match?.[1] ?? "";
    const method = match?.[2] ?? "";
    let body: Record<string, unknown> = {};
    let files: Record<string, { readonly filename?: string; readonly bytes: Uint8Array }> = {};
    if (typeof init?.body === "string" && init.body.trim().startsWith("{")) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    } else if (init?.body) {
      const headers = new Headers(init.headers);
      const contentType = headers.get("content-type") ?? "";
      if (contentType.includes("multipart/form-data")) {
        const chunks: Uint8Array[] = [];
        const raw = init.body as AsyncIterable<Uint8Array | string> | Uint8Array;
        if (raw instanceof Uint8Array) {
          chunks.push(raw);
        } else {
          for await (const chunk of raw) {
            chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
          }
        }
        const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        const parsed = parseMultipart(merged, contentType);
        body = parsed.fields;
        files = parsed.files;
      }
    }
    calls.push({ token, method, body, files });

    const bot = bots[token];
    if (!bot) {
      return json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    }
    const custom = bot.onMethod?.(method, body);
    if (custom) return custom;

    switch (method) {
      case "getMe":
        return json({
          id: bot.id,
          is_bot: true,
          first_name: bot.firstName,
          username: bot.username,
        });
      case "setMyCommands":
      case "setMyDescription":
      case "setMyShortDescription":
      case "sendChatAction":
      case "answerCallbackQuery":
        return json(true);
      case "getUpdates": {
        const batch = bot.updates.splice(0, bot.updates.length);
        return json(batch);
      }
      case "sendMessage": {
        const id = bot.nextMessageId++;
        return json({
          message_id: id,
          date: 1700000000,
          chat: { id: Number(body.chat_id ?? 0), type: "supergroup" },
          text: String(body.text ?? ""),
        });
      }
      case "editMessageText":
        return json({
          message_id: Number(body.message_id ?? 0),
          date: 1700000001,
          chat: { id: Number(body.chat_id ?? 0), type: "supergroup" },
          text: String(body.text ?? ""),
        });
      case "sendPhoto":
      case "sendAnimation": {
        const id = bot.nextMessageId++;
        return json({
          message_id: id,
          date: 1700000002,
          chat: { id: Number(body.chat_id ?? 0), type: "supergroup" },
        });
      }
      case "sendMediaGroup": {
        const rawMedia = typeof body.media === "string" ? JSON.parse(body.media) : [];
        const count = Array.isArray(rawMedia) ? rawMedia.length : 0;
        const chatId = Number(body.chat_id ?? 0);
        const list = Array.from({ length: count }, () => ({
          message_id: bot.nextMessageId++,
          date: 1700000002,
          chat: { id: chatId, type: "supergroup" },
        }));
        return json(list);
      }
      case "getChatMember":
        return json({ status: "member", user: { id: Number(body.user_id ?? 0), is_bot: false } });
      default:
        return json({ ok: false, error_code: 400, description: `Unsupported ${method}` }, 400);
    }
  }) as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      preset: "all",
      plugins: [
        {
          id: "telegram",
          enabled: true,
          config: { enableSecondBot: true, ...options.config },
        },
      ],
    },
  });
  kernel.services.register("store", {
    kv: {
      get: async (key: string) => (key === "remote_control:bindings_v1" ? bindings : undefined),
    },
  });
  kernel.services.register("app", {
    forPlugin: () => ({
      channels: {
        send: async () => ({ ok: true }),
        emitInbound: (msg: ChannelInboundMessage) => {
          inboundRecords.push(msg);
          return { ...msg, direction: "inbound" as const };
        },
        listMessages: () => [],
        notifyUpdated: () => {},
      },
      views: { invalidate: () => {} },
      storage: {
        get: async <T>(k: string) => storage.get(k) as T | undefined,
        set: async <T>(k: string, v: T) => {
          storage.set(k, v);
        },
      },
      secrets: {
        get: async (k: string) => secrets.get(k),
        set: async (k: string, v: string) => {
          secrets.set(k, v);
        },
        delete: async (k: string) => {
          secrets.delete(k);
        },
      },
    }),
  });

  const plugin = createTelegramPlugin({
    fetchImpl,
    autoPoll: false,
    ...options.pluginOptions,
  });
  kernel.register(plugin);

  const getProviders = () =>
    kernel.contributions.getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT);
  const getCommands = () =>
    kernel.contributions.getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT);

  async function init() {
    await kernel.reconcile();
    await flushMicrotasks(12);
    const p1 = getProviders().find((p) => p.id === TELEGRAM_CHANNEL_ID) as ExtendedProvider;
    const p2 = getProviders().find((p) => p.id === TELEGRAM_SECOND_CHANNEL_ID) as ExtendedProvider;
    const poll1 = getCommands().find((c) => c.id === "telegram.poll")!;
    const poll2 = getCommands().find((c) => c.id === "telegram-2.poll")!;
    const events1: ChannelInboundEvent[] = [];
    const events2: ChannelInboundEvent[] = [];
    p1.onInbound?.((e) => {
      events1.push(e);
    });
    p2.onInbound?.((e) => {
      events2.push(e);
    });
    return { p1, p2, poll1, poll2, events1, events2 };
  }

  return { kernel, bots, calls, storage, inboundRecords, init };
}

function makeTextUpdate(
  updateId: number,
  messageId: number,
  chatId: string,
  text: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 1700000000 + updateId,
      text,
      chat: { id: Number(chatId), type: "supergroup", is_forum: true },
      from: { id: 42, is_bot: false, first_name: "Alice", username: "alice" },
      ...overrides,
    },
  };
}

function countFenceLines(md: string): number {
  return md.split("\n").filter((l) => /^`{3,}/.test(l)).length;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("telegram group features", () => {
  it("keeps schema defaults backward-compatible and validates bounds", () => {
    const defaults = telegramSettingsSchema.parse({});
    expect(defaults.directTrigger).toBe(false);
    expect(defaults.contextSize).toBe(0);
    expect(defaults.debounceSeconds).toBe(0);
    expect(defaults.minIntervalSeconds).toBe(0);
    expect(defaults.muted).toBe(false);
    expect(defaults.directTrigger2).toBe(false);
    expect(defaults.contextSize2).toBe(0);
    expect(defaults.debounceSeconds2).toBe(0);
    expect(defaults.minIntervalSeconds2).toBe(0);
    expect(defaults.muted2).toBe(false);

    expect(telegramSettingsSchema.safeParse({ contextSize: 51 }).success).toBe(false);
    expect(telegramSettingsSchema.safeParse({ contextSize: -1 }).success).toBe(false);
    expect(telegramSettingsSchema.safeParse({ contextSize: 50 }).success).toBe(true);
    expect(telegramSettingsSchema.safeParse({ contextSize2: 51 }).success).toBe(false);
  });

  it("starts a new chunk rather than cutting a list item or a code block that fits in one", () => {
    const items = Array.from(
      { length: 60 },
      (_, i) => `- item ${i} ${"x".repeat(60)}\n  detail ${i} ${"y".repeat(40)}`,
    );
    const code = `\`\`\`ts\n${Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};`).join("\n")}\n\`\`\``;
    const chunks = chunkMarkdownForTelegram(`${items.join("\n")}\n\n${code}\n\nend`, 500);
    expect(chunks.length).toBeGreaterThan(10);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(500);
    for (const block of [...items, code]) {
      expect(chunks.filter((chunk) => chunk.includes(block))).toHaveLength(1);
    }
  });

  it("1. chunks long markdown replies with balanced code fences, replyTo only on first, buttons only on last, returns all messageIds, and falls back from HTML errors", async () => {
    const longCode = Array.from({ length: 160 }, (_, i) => `const line_${i} = ${i} < ${i + 1};`).join("\n");
    const md = `Intro\n\n\`\`\`ts\n${longCode}\n\`\`\`\n\nOutro`;

    const chunks = chunkMarkdownForTelegram(md, 1000);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1000);
      expect(countFenceLines(chunk) % 2).toBe(0);
      const html = renderMarkdownToTelegramHtml(chunk);
      expect((html.match(/<pre>/g) ?? []).length).toBe((html.match(/<\/pre>/g) ?? []).length);
    }

    // 4-backtick outer fence containing triple-backtick example stays balanced.
    const nested = `\`\`\`\`md\n${Array.from({ length: 40 }, () => "```ts\nconst x = 1;\n```").join("\n")}\n\`\`\`\``;
    const nestedChunks = chunkMarkdownForTelegram(nested, 400);
    expect(nestedChunks.length).toBeGreaterThan(2);
    for (const chunk of nestedChunks) {
      expect(chunk.length).toBeLessThanOrEqual(400);
      const fourTicks = chunk.split("\n").filter((l) => /^`{4}/.test(l)).length;
      expect(fourTicks % 2).toBe(0);
    }

    const h = createHarness();
    const { p1 } = await h.init();
    const buttons = { inline_keyboard: [[{ text: "Approve", callback_data: "rc|c1|ok" }]] };
    const longReply = `Header\n\`\`\`ts\n${Array.from({ length: 220 }, (_, i) => `const value_${i} = "${i}_payload";`).join("\n")}\n\`\`\`\nDone`;

    const res = await p1.send({
      target: GROUP_1,
      text: longReply,
      format: "markdown",
      replyTo: "77",
      replyMarkup: buttons,
    });
    const sends = h.calls.filter((c) => c.token === TOKEN_1 && c.method === "sendMessage");
    expect(res.ok).toBe(true);
    expect(sends.length).toBeGreaterThan(1);
    expect(res.messageIds).toHaveLength(sends.length);
    expect(res.messageId).toBe(res.messageIds![0]);
    expect(sends[0]!.body.reply_parameters).toEqual({ message_id: 77 });
    expect(sends[0]!.body.reply_markup).toBeUndefined();
    for (let i = 1; i < sends.length; i++) {
      expect(sends[i]!.body.reply_parameters).toBeUndefined();
    }
    expect(sends.at(-1)!.body.reply_markup).toEqual(buttons);
    for (const req of sends) {
      const txt = String(req.body.text);
      expect(txt.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
      expect((txt.match(/<pre>/g) ?? []).length).toBe((txt.match(/<\/pre>/g) ?? []).length);
    }

    // Negative: HTML rejected + reply target missing -> degrades gracefully without losing message.
    h.calls.length = 0;
    let attempt = 0;
    h.bots[TOKEN_1]!.onMethod = (method, body) => {
      if (method !== "sendMessage") return undefined;
      attempt++;
      if (attempt === 1) {
        return json({ ok: false, error_code: 400, description: "Bad Request: message to be replied not found" }, 400);
      }
      if (attempt === 2 && body.parse_mode === "HTML") {
        return json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
      }
      return undefined;
    };
    const fallbackRes = await p1.send({
      target: GROUP_1,
      text: "**Hello** <world>",
      format: "markdown",
      replyTo: "999",
      replyMarkup: buttons,
    });
    expect(fallbackRes.ok).toBe(true);
    const fbCalls = h.calls.filter((c) => c.method === "sendMessage");
    expect(fbCalls).toHaveLength(3);
    expect(fbCalls[2]!.body.parse_mode).toBeUndefined();
    expect(fbCalls[2]!.body.reply_parameters).toBeUndefined();
    expect(fbCalls[2]!.body.reply_markup).toEqual(buttons);
    expect(fbCalls[2]!.body.text).toBe("Hello <world>");

    // Over-escaped HTML (> 4096 chars) automatically sends plain text without parse_mode.
    h.calls.length = 0;
    h.bots[TOKEN_1]!.onMethod = undefined;
    const manyLessThan = "<".repeat(2000);
    const overRes = await p1.send({ target: GROUP_1, text: manyLessThan, format: "plain" });
    expect(overRes.ok).toBe(true);
    const overCall = h.calls.filter((c) => c.method === "sendMessage")[0]!;
    expect(overCall.body.parse_mode).toBeUndefined();
    expect(overCall.body.text).toBe(manyLessThan);

    // Long card splits with buttons only on the last chunk.
    h.calls.length = 0;
    const cardRes = await p1.sendCard(GROUP_1, {
      id: "card-long",
      title: "Approval",
      body: Array.from({ length: 120 }, (_, i) => `item ${i}: ${"x".repeat(40)}`).join("\n"),
      actions: [{ id: "yes", label: "Yes" }],
    });
    const cardCalls = h.calls.filter((c) => c.method === "sendMessage");
    expect(cardRes.ok).toBe(true);
    expect(cardCalls.length).toBeGreaterThan(1);
    expect(cardRes.messageIds).toHaveLength(cardCalls.length);
    for (let i = 0; i < cardCalls.length - 1; i++) {
      expect(cardCalls[i]!.body.reply_markup).toBeUndefined();
    }
    expect(cardCalls.at(-1)!.body.reply_markup).toBeDefined();

    // Negative: empty / deep-link-only text makes zero API calls.
    h.calls.length = 0;
    const emptyRes = await p1.send({ target: GROUP_1, text: "   mira://session/123   " });
    expect(emptyRes.ok).toBe(false);
    expect(h.calls.filter((c) => c.method === "sendMessage")).toHaveLength(0);

    // Default short reply keeps exact legacy return shape (no extra messageIds field).
    const shortRes = await p1.send({ target: GROUP_1, text: "短消息" });
    expect(shortRes.ok).toBe(true);
    expect(shortRes.messageId).toBeDefined();
    expect(shortRes).not.toHaveProperty("messageIds");

    h.kernel.dispose();
  });

  it("2. handles directTrigger per bot without faking addressed and excludes forwarded, bot, channel, and auto-forward messages", async () => {
    const h = createHarness({ config: { directTrigger: true, directTrigger2: false } });
    const { poll1, poll2, events1, events2 } = await h.init();

    h.bots[TOKEN_1]!.updates.push(
      // 1. Plain un-@'d group message -> addressed: false, directTrigger: true
      makeTextUpdate(1, 101, GROUP_1, "大家好，帮我看看"),
      // 2. Explicit @mention -> addressed: true, NO directTrigger
      makeTextUpdate(2, 102, GROUP_1, "@mira_one_bot 你好", {
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      // 3. Forwarded message -> addressed: false, NO directTrigger
      makeTextUpdate(3, 103, GROUP_1, "转发内容", {
        forward_origin: { type: "user", date: 1700000000 },
      }),
      // 4. Bot message -> addressed: false, NO directTrigger
      makeTextUpdate(4, 104, GROUP_1, "另一个机器人发言", {
        from: { id: 999, is_bot: true, first_name: "OtherBot", username: "other_bot" },
      }),
      // 5. Channel auto-forward -> never triggers / never emitted
      makeTextUpdate(5, 105, GROUP_1, "@mira_one_bot 频道自动转发帖子", {
        is_automatic_forward: true,
        sender_chat: { id: -100999, title: "NewsChannel" },
        from: { id: 777000, is_bot: false, first_name: "Telegram" },
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      // 6. Channel identity post -> senderKey: channel:-100888, NO directTrigger
      makeTextUpdate(6, 106, GROUP_1, "以频道身份发言", {
        sender_chat: { id: -100888, title: "SomeChannel" },
        from: { id: 136817688, is_bot: true, username: "Channel_Bot" },
      }),
    );
    // Second bot has directTrigger2: false -> must NOT get directTrigger.
    h.bots[TOKEN_2]!.updates.push(makeTextUpdate(1, 201, GROUP_2, "群2普通消息"));

    await poll1.handler({});
    await poll2.handler({});

    const e1 = events1 as ExtendedInboundText[];
    const e2 = events2 as ExtendedInboundText[];
    expect(e1.map((e) => e.messageId)).toEqual(["101", "102", "103", "104", "106"]);

    expect(e1[0]).toMatchObject({ addressed: false, directTrigger: true });
    expect(e1[1]).toMatchObject({ addressed: true });
    expect(e1[1]).not.toHaveProperty("directTrigger");
    expect(e1[2]).toMatchObject({ addressed: false, forwarded: true });
    expect(e1[2]).not.toHaveProperty("directTrigger");
    expect(e1[3]).toMatchObject({ addressed: false, senderIsBot: true });
    expect(e1[3]).not.toHaveProperty("directTrigger");
    expect(e1[4]).toMatchObject({
      addressed: false,
      senderKey: "channel:-100888",
      senderIsBot: true,
    });
    expect(e1[4]).not.toHaveProperty("directTrigger");

    expect(e2).toHaveLength(1);
    expect(e2[0]).toMatchObject({ addressed: false });
    expect(e2[0]).not.toHaveProperty("directTrigger");

    h.kernel.dispose();
  });

  it("3. records untrusted in-memory recentContext isolated by chat, topic, and bot with length caps and no delivered repeats", async () => {
    const h = createHarness({
      config: { contextSize: 3, contextSize2: 0 },
      pluginOptions: { contextMaxTotalChars: 650 },
    });
    const { poll1, poll2, events1, events2 } = await h.init();

    h.bots[TOKEN_1]!.updates.push(
      // General topic chatter (no thread_id and thread_id=1 both map to General "1")
      makeTextUpdate(1, 1, GROUP_1, "g1-" + "字".repeat(550)),
      makeTextUpdate(2, 2, GROUP_1, "g2-general", { message_thread_id: 1 }),
      // Topic 42 chatter (must stay isolated from General and topic 99)
      makeTextUpdate(3, 3, GROUP_1, "t42-secret", { message_thread_id: 42, is_topic_message: true }),
      // Channel auto-forward in General -> recorded in context, never triggers
      makeTextUpdate(4, 4, GROUP_1, "ch-post", {
        is_automatic_forward: true,
        sender_chat: { id: -100777, title: "Updates" },
        from: { id: 777000, is_bot: false, first_name: "Telegram" },
      }),
      // Command -> neither recorded nor consumes context
      makeTextUpdate(5, 5, GROUP_1, "/status"),
      // Trigger in General
      makeTextUpdate(6, 6, GROUP_1, "@mira_one_bot 总结一下", {
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      // Second trigger in General -> context must be empty (no repeats, no previous trigger)
      makeTextUpdate(7, 7, GROUP_1, "@mira_one_bot 再来一次", {
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      // Trigger in Topic 99 -> must NOT see Topic 42 or General messages
      makeTextUpdate(8, 8, GROUP_1, "@mira_one_bot topic99", {
        message_thread_id: 99,
        is_topic_message: true,
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      // Trigger in Topic 42 -> must see ONLY t42-secret
      makeTextUpdate(9, 9, GROUP_1, "@mira_one_bot topic42", {
        message_thread_id: 42,
        is_topic_message: true,
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
    );
    // Second bot has contextSize2: 0
    h.bots[TOKEN_2]!.updates.push(
      makeTextUpdate(1, 50, GROUP_2, "chatter"),
      makeTextUpdate(2, 51, GROUP_2, "@mira_two_bot ping", {
        entities: [{ type: "mention", offset: 0, length: "@mira_two_bot".length }],
      }),
    );

    await poll1.handler({});
    await poll2.handler({});

    const byId = (id: string) =>
      (events1 as ExtendedInboundText[]).find((e) => e.messageId === id)!;

    // Message 4 (auto-forward) was NOT emitted.
    expect(byId("4")).toBeUndefined();
    // Command /status did NOT attach or consume context.
    expect(byId("5").recentContext).toBeUndefined();

    // First trigger in General got truncated g1 (<=500), g2-general, and auto-forward ch-post (NO t42-secret, NO /status).
    const ctx6 = byId("6").recentContext!;
    expect(ctx6.map((c) => c.messageId)).toEqual(["1", "2", "4"]);
    expect(Array.from(ctx6[0]!.text).length).toBeLessThanOrEqual(500);
    expect(ctx6[0]!.text.endsWith("…")).toBe(true);
    expect(ctx6[1]).toMatchObject({ messageId: "2", senderName: "@alice", text: "g2-general" });
    expect(ctx6[2]!.senderName).toContain("Updates");
    expect(typeof ctx6[2]!.timestamp).toBe("number");
    const totalChars = ctx6.reduce((sum, c) => sum + Array.from(c.text).length, 0);
    expect(totalChars).toBeLessThanOrEqual(650);

    // Second trigger in General has no stale or already-delivered messages.
    expect(byId("7").recentContext).toBeUndefined();
    // Topic 99 is isolated from Topic 42 and General.
    expect(byId("8").recentContext).toBeUndefined();
    // Topic 42 sees only its own chatter.
    expect(byId("9").recentContext?.map((c) => c.messageId)).toEqual(["3"]);

    // Context is never persisted to storage (only per-bot poll offsets exist).
    expect([...h.storage.keys()].sort()).toEqual(["lastUpdateId", "lastUpdateId2"]);

    // Bot 2 stays unaffected (contextSize2: 0).
    expect((events2 as ExtendedInboundText[])[1]!.recentContext).toBeUndefined();

    h.kernel.dispose();
  });

  it("4. batches only same chat+topic+sender, bypasses commands/buttons/replies-to-bot, enforces length & max-wait caps, and clears timers on dispose", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      config: { directTrigger: true, debounceSeconds: 2, minIntervalSeconds: 0, directTrigger2: true, debounceSeconds2: 0 },
      pluginOptions: { batchMaxWaitMs: 5000, batchMaxTextChars: 20 },
    });
    const { poll1, poll2, events1, events2 } = await h.init();

    // Alice sends 2 msgs -> debounced & merged; Bob sends 1 msg -> NEVER merged with Alice;
    // Alice sends in topic 42 -> NEVER merged with General;
    // Command, button callback, and direct reply to bot -> IMMEDIATE (0 delay).
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(1, 1, GROUP_1, "hello"),
      makeTextUpdate(2, 2, GROUP_1, "world"),
      makeTextUpdate(3, 3, GROUP_1, "bob-msg", {
        from: { id: 99, is_bot: false, first_name: "Bob", username: "bob" },
      }),
      makeTextUpdate(4, 4, GROUP_1, "topic42-msg", {
        message_thread_id: 42,
        is_topic_message: true,
      }),
      makeTextUpdate(5, 5, GROUP_1, "/status"),
      makeTextUpdate(6, 6, GROUP_1, "同意", {
        reply_to_message: {
          message_id: 50,
          text: "是否继续？",
          from: { id: 111, is_bot: true, username: "mira_one_bot" },
        },
      }),
      {
        update_id: 7,
        callback_query: {
          id: "cbq_fast",
          from: { id: 42, is_bot: false, first_name: "Alice", username: "alice" },
          chat_instance: "ci",
          message: {
            message_id: 60,
            date: 1700000000,
            text: "Approve?",
            chat: { id: Number(GROUP_1), type: "supergroup" },
            reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "rc|card1|yes" }]] },
          },
          data: "rc|card1|yes",
        },
      },
    );
    // Bot 2 has debounceSeconds2: 0 -> delivers immediately.
    h.bots[TOKEN_2]!.updates.push(makeTextUpdate(1, 500, GROUP_2, "bot2-instant"));

    await poll1.handler({});
    await poll2.handler({});

    // Immediate deliveries ONLY: command, reply-to-bot, callback action, and bot2.
    expect(
      events1.map((e) =>
        e.kind === "text" ? e.messageId : e.kind === "action" ? `act:${e.cardId}` : e.kind,
      ),
    ).toEqual([
      "5",
      "6",
      "act:card1",
    ]);
    expect((events2 as ExtendedInboundText[]).map((e) => e.messageId)).toEqual(["500"]);

    // Advance 1999ms -> buffered messages still waiting.
    await vi.advanceTimersByTimeAsync(1999);
    expect(events1).toHaveLength(3);

    // Advance 1ms -> Alice(General 1+2), Bob(General 3), Alice(topic42 4) flush separately!
    await vi.advanceTimersByTimeAsync(1);
    const flushed = (events1.slice(3) as ExtendedInboundText[]).map((e) => ({
      messageId: e.messageId,
      messageIds: e.messageIds,
      senderKey: e.senderKey,
      text: e.text,
      addressed: e.addressed,
      directTrigger: e.directTrigger,
    }));
    expect(flushed).toEqual([
      {
        messageId: "2",
        messageIds: ["1", "2"],
        senderKey: "user:42",
        text: "hello\n\nworld",
        addressed: false,
        directTrigger: true,
      },
      {
        messageId: "3",
        messageIds: undefined,
        senderKey: "user:99",
        text: "bob-msg",
        addressed: false,
        directTrigger: true,
      },
      {
        messageId: "4",
        messageIds: undefined,
        senderKey: "user:42",
        text: "topic42-msg",
        addressed: false,
        directTrigger: true,
      },
    ]);

    // Total text length cap (20 chars) forces immediate flush of previous item.
    const beforeCap = events1.length;
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(10, 10, GROUP_1, "123456789012"),
      makeTextUpdate(11, 11, GROUP_1, "abcdefghijkl"),
    );
    await poll1.handler({});
    expect(events1.length).toBe(beforeCap + 1);
    expect((events1[beforeCap] as ExtendedInboundText).messageId).toBe("10");

    // Max wait cap (5000ms) flushes even when messages arrive every 1500ms (< 2000ms debounce).
    await vi.advanceTimersByTimeAsync(2000);
    const beforeWait = events1.length;
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(20, 20, GROUP_1, "a"));
    await poll1.handler({});
    await vi.advanceTimersByTimeAsync(1500);
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(21, 21, GROUP_1, "b"));
    await poll1.handler({});
    await vi.advanceTimersByTimeAsync(1500);
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(22, 22, GROUP_1, "c"));
    await poll1.handler({});
    await vi.advanceTimersByTimeAsync(1500);
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(23, 23, GROUP_1, "d"));
    await poll1.handler({});
    expect(events1.length).toBe(beforeWait);
    await vi.advanceTimersByTimeAsync(500);
    expect(events1.length).toBe(beforeWait + 1);
    expect((events1[beforeWait] as ExtendedInboundText).messageIds).toEqual(["20", "21", "22", "23"]);

    // Dispose clears pending batch timers so nothing fires afterward.
    const beforeDispose = events1.length;
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(30, 30, GROUP_1, "dropped"));
    await poll1.handler({});
    h.kernel.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events1.length).toBe(beforeDispose);
  });

  it("4b. enforces minIntervalSeconds without delaying replies to bot or merging across senders", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      config: { directTrigger: true, debounceSeconds: 0, minIntervalSeconds: 10 },
    });
    const { poll1, events1 } = await h.init();

    // t=0: Alice msg 1 delivers immediately.
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(1, 1, GROUP_1, "first"));
    await poll1.handler({});
    expect(events1).toHaveLength(1);

    // t=2s: Alice msg 2 buffered; t=3s: Bob msg 3 buffered separately; t=4s: reply-to-bot bypasses immediately!
    await vi.advanceTimersByTimeAsync(2000);
    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(2, 2, GROUP_1, "alice-2"));
    await poll1.handler({});
    await vi.advanceTimersByTimeAsync(1000);
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(3, 3, GROUP_1, "bob-3", {
        from: { id: 99, is_bot: false, first_name: "Bob", username: "bob" },
      }),
    );
    await poll1.handler({});
    await vi.advanceTimersByTimeAsync(1000);
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(4, 4, GROUP_1, "approve", {
        reply_to_message: {
          message_id: 90,
          text: "确认吗",
          from: { id: 111, is_bot: true, username: "mira_one_bot" },
        },
      }),
    );
    await poll1.handler({});
    expect(events1.map((e) => (e as ExtendedInboundText).messageId)).toEqual(["1", "4"]);

    // t=10s: Alice flushes; Bob stays separate and waits one more 10s interval (until t=20s).
    await vi.advanceTimersByTimeAsync(6000);
    expect(events1.map((e) => (e as ExtendedInboundText).messageId)).toEqual(["1", "4", "2"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events1.map((e) => (e as ExtendedInboundText).messageId)).toEqual(["1", "4", "2", "3"]);

    h.kernel.dispose();
  });

  it("5. mute drops inbound messages/commands/buttons/context, clears buffers, blocks outbound, advances offset, and does not replay after unmute", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      config: { directTrigger: true, contextSize: 5, debounceSeconds: 5, muted: false, muted2: false },
    });
    const { p1, p2, poll1, poll2, events1, events2 } = await h.init();

    // Seed pending batch buffer & context before muting.
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(1, 1, GROUP_1, "ctx-before-mute", {
        forward_origin: { type: "user", date: 1700000000 },
      }),
      makeTextUpdate(2, 2, GROUP_1, "buffered-before-mute"),
    );
    await poll1.handler({});

    // Mute bot 1 only.
    h.kernel.setPluginConfig(TELEGRAM_CHANNEL_ID, {
      enableSecondBot: true,
      directTrigger: true,
      contextSize: 5,
      debounceSeconds: 5,
      muted: true,
      muted2: false,
    });
    await flushMicrotasks();
    h.calls.length = 0;

    // Inbound text, command, and callback while muted.
    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(3, 3, GROUP_1, "@mira_one_bot while muted", {
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      makeTextUpdate(4, 4, GROUP_1, "/status"),
      {
        update_id: 5,
        callback_query: {
          id: "cbq_muted",
          from: { id: 42, is_bot: false, first_name: "Alice", username: "alice" },
          chat_instance: "ci",
          message: {
            message_id: 70,
            date: 1700000000,
            text: "Card",
            chat: { id: Number(GROUP_1), type: "supergroup" },
            reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "rc|c|yes" }]] },
          },
          data: "rc|c|yes",
        },
      },
    );
    await poll1.handler({});
    expect(h.storage.get("lastUpdateId")).toBe(5);
    // Only non-muted event was the forwarded message before mute.
    expect((events1 as ExtendedInboundText[]).map((e) => e.messageId)).toEqual(["1"]);
    // Button got silent empty ack only, no editMessageText.
    const cbCalls = h.calls.filter((c) => c.token === TOKEN_1 && c.method === "answerCallbackQuery");
    expect(cbCalls).toHaveLength(1);
    expect(cbCalls[0]!.body.text).toBeUndefined();
    expect(h.calls.filter((c) => c.token === TOKEN_1 && c.method === "editMessageText")).toHaveLength(0);

    // Zero outbound API calls while muted.
    const beforeOut = h.calls.length;
    expect((await p1.send({ target: GROUP_1, text: "nope" })).ok).toBe(false);
    expect((await p1.sendCard(GROUP_1, { id: "c", title: "T", body: "B", actions: [] })).ok).toBe(false);
    expect((await p1.editCard(GROUP_1, "10", "x")).ok).toBe(false);
    expect((await p1.editText(GROUP_1, "10", "x")).ok).toBe(false);
    await p1.sendTyping(GROUP_1);
    expect((await p1.sendImages(GROUP_1, [{ data: PNG_BYTES, mimeType: "image/png" }])).ok).toBe(false);
    expect(h.calls.length).toBe(beforeOut);

    // Bot 2 is completely unaffected.
    h.bots[TOKEN_2]!.updates.push(makeTextUpdate(1, 300, GROUP_2, "@mira_two_bot alive", {
      entities: [{ type: "mention", offset: 0, length: "@mira_two_bot".length }],
    }));
    await poll2.handler({});
    expect(events2).toHaveLength(1);
    expect((await p2.send({ target: GROUP_2, text: "ok" })).ok).toBe(true);

    // Unmute bot 1 -> cleared buffer & muted messages must NOT replay, context is empty.
    h.kernel.setPluginConfig(TELEGRAM_CHANNEL_ID, {
      enableSecondBot: true,
      directTrigger: true,
      contextSize: 5,
      debounceSeconds: 0,
      muted: false,
      muted2: false,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((events1 as ExtendedInboundText[]).map((e) => e.messageId)).toEqual(["1"]);

    h.bots[TOKEN_1]!.updates.push(makeTextUpdate(6, 6, GROUP_1, "after-unmute"));
    await poll1.handler({});
    const afterEvent = (events1 as ExtendedInboundText[]).at(-1)!;
    expect(afterEvent.messageId).toBe("6");
    expect(afterEvent.recentContext).toBeUndefined();

    h.kernel.dispose();
  });

  it("6. editText handles not-modified, HTML fallback, retry_after (retry once vs >30s return), token redaction, and single-shot sendTyping", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const { p1 } = await h.init();

    // Positive editText.
    expect((await p1.editText(GROUP_1, "55", "**进度 1**", { format: "markdown" })).ok).toBe(true);

    // Content unchanged -> ok: true.
    h.bots[TOKEN_1]!.onMethod = (method) =>
      method === "editMessageText"
        ? json({ ok: false, error_code: 400, description: "Bad Request: message is not modified" }, 400)
        : undefined;
    expect((await p1.editText(GROUP_1, "55", "same")).ok).toBe(true);

    // HTML parse error -> plain fallback.
    h.calls.length = 0;
    let htmlAttempts = 0;
    h.bots[TOKEN_1]!.onMethod = (method, body) => {
      if (method !== "editMessageText") return undefined;
      htmlAttempts++;
      if (htmlAttempts === 1 && body.parse_mode === "HTML") {
        return json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
      }
      return undefined;
    };
    expect((await p1.editText(GROUP_1, "55", "**raw** <b> text", { format: "markdown" })).ok).toBe(true);
    const editCalls = h.calls.filter((c) => c.method === "editMessageText");
    expect(editCalls).toHaveLength(2);
    expect(editCalls[1]!.body.parse_mode).toBeUndefined();
    expect(editCalls[1]!.body.text).toBe("raw <b> text");

    // Rate limit retry_after: 2 -> waits 2s, retries once, succeeds.
    let rlAttempts = 0;
    h.bots[TOKEN_1]!.onMethod = (method) => {
      if (method !== "editMessageText") return undefined;
      rlAttempts++;
      if (rlAttempts === 1) {
        return json(
          { ok: false, error_code: 429, description: "Too Many Requests: retry after 2", parameters: { retry_after: 2 } },
          429,
        );
      }
      return undefined;
    };
    const rlPromise = p1.editText(GROUP_1, "55", "progress");
    await flushMicrotasks(10);
    expect(rlAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await rlPromise).toEqual({ ok: true });
    expect(rlAttempts).toBe(2);

    // Rate limit retry_after: 60 -> does not block, returns retryAfterMs immediately; redacts secrets.
    h.bots[TOKEN_1]!.onMethod = (method) =>
      method === "editMessageText"
        ? json(
            {
              ok: false,
              error_code: 429,
              description: `Too Many Requests at https://api.telegram.org/file/bot${TOKEN_1}/x.png`,
              parameters: { retry_after: 60 },
            },
            429,
          )
        : undefined;
    const rlBig = await p1.editText(GROUP_1, "55", "progress");
    expect(rlBig.ok).toBe(false);
    expect(rlBig.retryAfterMs).toBe(60_000);
    expect(rlBig.error).not.toContain(TOKEN_1);
    expect(rlBig.error).not.toContain("/file/bot" + TOKEN_1);

    // sendTyping is strictly single-shot (no auto renewal).
    h.calls.length = 0;
    h.bots[TOKEN_1]!.onMethod = undefined;
    await p1.sendTyping(GROUP_1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.calls.filter((c) => c.method === "sendChatAction")).toHaveLength(1);

    h.kernel.dispose();
  });

  it("7. sendImages validates bytes/headers/limits, sends single photos, albums, GIFs, caption overflow, replyTo, and lane topics", async () => {
    expect(detectOutboundImageMimeType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectOutboundImageMimeType(PNG_BYTES)).toBe("image/png");
    expect(detectOutboundImageMimeType(WEBP_BYTES)).toBe("image/webp");
    expect(detectOutboundImageMimeType(GIF_BYTES)).toBe("image/gif");
    expect(detectOutboundImageMimeType(HTML_BYTES)).toBeUndefined();

    // Negative validation unit checks (no API calls possible).
    expect(validateOutboundImages([]).ok).toBe(false);
    expect(
      validateOutboundImages(
        Array.from({ length: 11 }, () => ({ data: PNG_BYTES, mimeType: "image/png" })),
      ).ok,
    ).toBe(false);
    expect(
      validateOutboundImages([
        { data: "/tmp/secret.png" as unknown as Uint8Array, mimeType: "image/png" },
      ]).ok,
    ).toBe(false);
    expect(
      validateOutboundImages([
        { data: "https://example.com/a.png" as unknown as Uint8Array, mimeType: "image/png" },
      ]).ok,
    ).toBe(false);
    expect(validateOutboundImages([{ data: HTML_BYTES, mimeType: "image/png" }]).ok).toBe(false);
    expect(validateOutboundImages([{ data: PNG_BYTES, mimeType: "image/jpeg" }]).ok).toBe(false);
    expect(validateOutboundImages([{ data: new Uint8Array(0), mimeType: "image/png" }]).ok).toBe(false);
    expect(
      validateOutboundImages([{ data: new Uint8Array(10 * 1024 * 1024 + 1), mimeType: "image/png" }]).ok,
    ).toBe(false);

    const storage = new Map<string, unknown>([
      ["forum_topics_v1", { [GROUP_1]: { decision: 55, secretary: 66, activity: 77 } }],
    ]);
    const h = createHarness({ storage });
    const { p1 } = await h.init();

    // Negative: invalid payload sends zero media/message HTTP calls.
    h.calls.length = 0;
    const badRes = await p1.sendImages(GROUP_1, [
      { data: "/etc/passwd" as unknown as Uint8Array, mimeType: "image/png" },
    ]);
    expect(badRes.ok).toBe(false);
    expect(
      h.calls.filter((c) =>
        ["sendPhoto", "sendMediaGroup", "sendAnimation", "sendMessage"].includes(c.method),
      ),
    ).toHaveLength(0);

    // Positive: single image with caption, replyTo, and lane topic.
    const single = await p1.sendImages(
      GROUP_1,
      [{ data: PNG_BYTES, mimeType: "image/png", fileName: "../shot.png" }],
      { caption: "截图", replyTo: "88", lane: "decision" },
    );
    expect(single.ok).toBe(true);
    expect(single.messageIds).toHaveLength(1);
    const photoCall = h.calls.find((c) => c.method === "sendPhoto")!;
    expect(photoCall.body.message_thread_id).toBe("55");
    expect(photoCall.body.caption).toBe("截图");
    expect(JSON.parse(String(photoCall.body.reply_parameters))).toEqual({ message_id: 88 });
    const photoRef = String(photoCall.body.photo).replace(/^attach:\/\//, "");
    expect(photoCall.files[photoRef]?.filename).toBe("shot.png");

    // Positive: 3 images -> album via sendMediaGroup, plus long caption overflow -> follow-up sendMessage.
    h.calls.length = 0;
    const longCap = "说明".repeat(600);
    const album = await p1.sendImages(
      GROUP_1,
      [
        { data: JPEG_BYTES, mimeType: "image/jpg" },
        { data: PNG_BYTES, mimeType: "image/png" },
        { data: WEBP_BYTES, mimeType: "image/webp" },
      ],
      { caption: longCap, replyTo: "90", lane: "activity" },
    );
    expect(album.ok).toBe(true);
    const groupCall = h.calls.find((c) => c.method === "sendMediaGroup")!;
    expect(groupCall.body.message_thread_id).toBe("77");
    expect(JSON.parse(String(groupCall.body.reply_parameters))).toEqual({ message_id: 90 });
    const parsedMedia = JSON.parse(String(groupCall.body.media)) as Array<{ caption?: string }>;
    expect(parsedMedia).toHaveLength(3);
    expect(parsedMedia[0]!.caption?.length).toBe(1024);
    expect(parsedMedia[1]!.caption).toBeUndefined();
    const tailMsg = h.calls.find((c) => c.method === "sendMessage")!;
    expect(tailMsg.body.message_thread_id).toBe(77);
    expect(tailMsg.body.reply_parameters).toBeUndefined();
    expect(album.messageIds).toHaveLength(4);

    // Positive: still image + GIF -> sendPhoto + sendAnimation, replyTo only on first.
    h.calls.length = 0;
    const mixed = await p1.sendImages(
      GROUP_1,
      [
        { data: PNG_BYTES, mimeType: "image/png" },
        { data: GIF_BYTES, mimeType: "image/gif", fileName: "demo.gif" },
      ],
      { caption: "mixed", replyTo: "91" },
    );
    expect(mixed.ok).toBe(true);
    expect(mixed.messageIds).toHaveLength(2);
    expect(h.calls.find((c) => c.method === "sendPhoto")!.body.reply_parameters).toBeDefined();
    expect(h.calls.find((c) => c.method === "sendAnimation")!.body.reply_parameters).toBeUndefined();

    // Error redaction when Telegram rejects upload with token/URL in error.
    h.bots[TOKEN_1]!.onMethod = (method) =>
      method === "sendPhoto"
        ? json(
            {
              ok: false,
              error_code: 400,
              description: `Failed https://api.telegram.org/file/bot${TOKEN_1}/photo.jpg`,
            },
            400,
          )
        : undefined;
    const errRes = await p1.sendImages(GROUP_1, [{ data: PNG_BYTES, mimeType: "image/png" }]);
    expect(errRes.ok).toBe(false);
    expect(errRes.error).not.toContain(TOKEN_1);
    expect(errRes.error).not.toContain("photo.jpg");

    h.kernel.dispose();
  });

  it("8. keeps anonymous admins and channel identities untrusted without identity inference and never triggers on auto-forwards", async () => {
    const h = createHarness({ config: { directTrigger: true, contextSize: 5 } });
    const { poll1, events1 } = await h.init();

    h.bots[TOKEN_1]!.updates.push(
      makeTextUpdate(1, 1, GROUP_1, "匿名管理员发言", {
        from: { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" },
        sender_chat: { id: Number(GROUP_1), title: "Group" },
        author_signature: "Boss",
      }),
      makeTextUpdate(2, 2, GROUP_1, "@mira_one_bot 自动转发", {
        is_automatic_forward: true,
        sender_chat: { id: -100555, title: "LinkedChannel" },
        from: { id: 777000, is_bot: false, first_name: "Telegram" },
        entities: [{ type: "mention", offset: 0, length: "@mira_one_bot".length }],
      }),
      makeTextUpdate(3, 3, GROUP_1, "频道身份发言", {
        sender_chat: { id: -100666, title: "ExternalChannel" },
        from: { id: 136817688, is_bot: true, username: "Channel_Bot" },
      }),
    );

    await poll1.handler({});
    // No getChatAdministrators call (real-identity inference is out of scope).
    expect(h.calls.filter((c) => c.method === "getChatAdministrators")).toHaveLength(0);

    const e1 = events1 as ExtendedInboundText[];
    expect(e1.map((e) => e.messageId)).toEqual(["1", "3"]);
    expect(e1[0]).toMatchObject({
      senderKey: `anon-admin:${GROUP_1}`,
      senderName: "@GroupAnonymousBot",
      addressed: false,
    });
    expect(e1[1]).toMatchObject({
      senderKey: "channel:-100666",
      senderIsBot: true,
      addressed: false,
    });
    expect(e1[1]).not.toHaveProperty("directTrigger");

    h.kernel.dispose();
  });
});
