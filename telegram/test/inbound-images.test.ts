import { createKernel } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  type ChannelInboundEvent,
  type ChannelInboundMessage,
  type ChannelProvider,
  type CommandDefinition,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  createTelegramPlugin,
  TELEGRAM_CHANNEL_ID,
  TELEGRAM_SECOND_CHANNEL_ID,
  type InboundImageRef,
  type LoadedInboundImage,
  type LoadInboundImageOptions,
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
const HTML_BYTES = new TextEncoder().encode("<html>not an image</html>");

type InboundWithImages = Extract<ChannelInboundEvent, { kind: "text" }> & {
  addressed?: boolean;
  replyToMessageId?: string;
  replyToText?: string;
  replyToSenderIsSelf?: boolean;
  images?: readonly InboundImageRef[];
  droppedImageCount?: number;
};

type ProviderWithImages = ChannelProvider & {
  loadInboundImage(
    ref: string,
    options: LoadInboundImageOptions,
  ): Promise<LoadedInboundImage>;
};

interface FakeFileEntry {
  readonly filePath: string;
  readonly fileSize?: number;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  readonly omitContentLength?: boolean;
  readonly streamChunks?: readonly Uint8Array[];
  readonly status?: number;
  readonly errorText?: string;
  readonly hangForever?: boolean;
}

interface BotMock {
  readonly id: number;
  readonly username: string;
  readonly firstName: string;
  updates: unknown[];
  files: Record<string, FakeFileEntry>;
  failGetFile?: (fileId: string) => string | undefined;
}

function json(result: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status === 200 ? { ok: true, result } : result),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createHarness(options: {
  secrets?: Map<string, string>;
  bindings?: Record<string, unknown>;
  bots?: Record<string, BotMock>;
  pluginOptions?: Partial<TelegramPluginOptions>;
  onFileDownload?: (url: string, signal?: AbortSignal | null) => void;
}) {
  const secrets = options.secrets ?? new Map<string, string>([
    ["botToken", TOKEN_1],
    ["botToken2", TOKEN_2],
  ]);
  const storage = new Map<string, unknown>();
  const bindings = options.bindings ?? {
    telegram: {
      channelId: "telegram",
      peerId: GROUP_1,
      chatType: "group",
      ownerSenderKeys: ["user:42"],
      activeTarget: { kind: "secretary" },
      boundAt: 1700000000000,
    },
    "telegram-2": {
      channelId: "telegram-2",
      peerId: GROUP_2,
      chatType: "group",
      ownerSenderKeys: ["user:42"],
      activeTarget: { kind: "secretary" },
      boundAt: 1700000000000,
    },
  };
  const bots = options.bots ?? {
    [TOKEN_1]: {
      id: 111,
      username: "mira_one_bot",
      firstName: "Mira One",
      updates: [],
      files: {},
    },
    [TOKEN_2]: {
      id: 222,
      username: "mira_two_bot",
      firstName: "Mira Two",
      updates: [],
      files: {},
    },
  };
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const fileDownloads: Array<{ url: string; aborted: boolean }> = [];
  const inboundMessages: ChannelInboundMessage[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const fileMatch = /\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (fileMatch) {
      const token = fileMatch[1]!;
      const filePath = decodeURIComponent(fileMatch[2]!);
      const record = { url, aborted: Boolean(init?.signal?.aborted) };
      fileDownloads.push(record);
      init?.signal?.addEventListener("abort", () => {
        record.aborted = true;
      }, { once: true });
      options.onFileDownload?.(url, init?.signal);
      requests.push({ url, method: "downloadFile" });

      const bot = bots[token];
      const entry = bot
        ? Object.values(bot.files).find((f) => f.filePath === filePath)
        : undefined;
      if (!entry) {
        return new Response("Not Found", { status: 404 });
      }
      if (entry.hangForever) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error(`network error at ${url}`)),
            { once: true },
          );
        });
      }
      if (entry.status && entry.status >= 300) {
        return new Response(entry.errorText ?? `failed fetching ${url}`, {
          status: entry.status,
          ...(entry.status >= 300 && entry.status < 400
            ? { headers: { Location: `https://evil.example/${token}` } }
            : {}),
        });
      }
      if (entry.streamChunks) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of entry.streamChunks!) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": entry.contentType ?? "application/octet-stream",
          },
        });
      }
      const headers: Record<string, string> = {
        "Content-Type": entry.contentType ?? "application/octet-stream",
      };
      if (!entry.omitContentLength) {
        headers["Content-Length"] = String(entry.bytes.byteLength);
      }
      return new Response(entry.bytes, { status: 200, headers });
    }

    const match = /\/bot([^/]+)\/([^/?#]+)/.exec(url);
    const token = match?.[1] ?? "";
    const method = match?.[2] ?? "";
    const body =
      typeof init?.body === "string" && init.body.trim().startsWith("{")
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    requests.push({ url, method, body });

    const bot = bots[token];
    if (!bot) {
      return json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
    }

    if (method === "getMe") {
      return json({
        id: bot.id,
        is_bot: true,
        first_name: bot.firstName,
        username: bot.username,
      });
    }
    if (method === "getUpdates") {
      const batch = bot.updates;
      bot.updates = [];
      return json(batch);
    }
    if (method === "getFile") {
      const fileId = String(body?.file_id ?? "");
      const failDesc = bot.failGetFile?.(fileId);
      if (failDesc) {
        return json({ ok: false, error_code: 400, description: failDesc }, 400);
      }
      const entry = bot.files[fileId];
      if (!entry) {
        return json({ ok: false, error_code: 400, description: "invalid file_id" }, 400);
      }
      return json({
        file_id: fileId,
        file_unique_id: `uniq_${fileId}`,
        file_path: entry.filePath,
        ...(entry.fileSize !== undefined ? { file_size: entry.fileSize } : {}),
      });
    }
    return json(true);
  }) as typeof fetch;

  const kernel = createKernel({
    pluginsConfig: {
      preset: "all",
      plugins: [{ id: "telegram", enabled: true, config: {} }],
    },
  });
  kernel.services.register("store", {
    kv: {
      async get(key: string) {
        if (key === "remote_control:bindings_v1") return bindings;
        return undefined;
      },
    },
  });
  kernel.services.register("app", {
    forPlugin() {
      return {
        channels: {
          async send() {
            return { ok: true };
          },
          emitInbound(msg: ChannelInboundMessage) {
            inboundMessages.push(msg);
            return { ...msg, direction: "inbound" as const };
          },
          listMessages() {
            return [];
          },
          notifyUpdated() {},
        },
        views: { invalidate() {} },
        storage: {
          async get(k: string) {
            return storage.get(k);
          },
          async set(k: string, v: unknown) {
            storage.set(k, structuredClone(v));
          },
        },
        secrets: {
          async get(k: string) {
            return secrets.get(k);
          },
          async set(k: string, v: string) {
            secrets.set(k, v);
          },
          async delete(k: string) {
            secrets.delete(k);
          },
        },
      };
    },
  });

  kernel.register(
    createTelegramPlugin({
      fetchImpl,
      autoPoll: false,
      ...options.pluginOptions,
    }),
  );

  const getProvider = (id: string) =>
    kernel.contributions
      .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
      .find((p) => p.id === id) as ProviderWithImages;
  const getCmd = (id: string) =>
    kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id)!;

  return {
    kernel,
    bots,
    requests,
    fileDownloads,
    inboundMessages,
    getProvider,
    getCmd,
  };
}

describe("telegram inbound images", () => {
  it("supports single captioned photo, pure photo reply to bot, replied-to image, image documents, ignores unsupported media and topic roots, and never downloads on receipt", async () => {
    const h = createHarness({});
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(
      () =>
        h.getProvider(TELEGRAM_CHANNEL_ID).status().account === "@mira_one_bot" &&
        h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account === "@mira_two_bot",
    );

    const bot1 = h.bots[TOKEN_1]!;
    bot1.files = {
      photo_med: { filePath: "photos/med.jpg", fileSize: 1200, bytes: JPEG_BYTES },
      doc_png: { filePath: "documents/shot.png", fileSize: 800, bytes: PNG_BYTES, contentType: "image/png" },
      doc_webp: { filePath: "documents/shot.webp", fileSize: 900, bytes: WEBP_BYTES, contentType: "application/octet-stream" },
      reply_pic: { filePath: "photos/replied.jpg", fileSize: 500, bytes: JPEG_BYTES },
    };

    const events: InboundWithImages[] = [];
    h.getProvider(TELEGRAM_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events.push(ev as InboundWithImages);
    });

    const from = { id: 99, is_bot: false, first_name: "Member" };
    const chat = { id: Number(GROUP_1), type: "supergroup" };

    bot1.updates = [
      // 1. Single photo with caption + @bot; largest size > 5 MiB must be skipped in favor of medium.
      {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1700000000,
          caption: "@mira_one_bot 看这张图",
          caption_entities: [{ type: "mention", offset: 0, length: 13 }],
          chat,
          from,
          photo: [
            { file_id: "photo_small", width: 90, height: 90, file_size: 100 },
            { file_id: "photo_med", width: 1280, height: 720, file_size: 1200 },
            { file_id: "photo_huge", width: 4096, height: 4096, file_size: 6 * 1024 * 1024 },
          ],
        },
      },
      // 2. Captionless pure photo directly replying to bot 1 -> MUST emit with text: "".
      {
        update_id: 2,
        message: {
          message_id: 2,
          date: 1700000000,
          chat,
          from,
          photo: [{ file_id: "photo_med", width: 800, height: 600, file_size: 1200 }],
          reply_to_message: {
            message_id: 10,
            from: { id: 111, is_bot: true },
            text: "发我截图看看",
          },
        },
      },
      // 3. Captionless photo in group NOT @-mentioning or replying to bot -> MUST NOT emit.
      {
        update_id: 3,
        message: {
          message_id: 3,
          date: 1700000000,
          chat,
          from,
          photo: [{ file_id: "photo_med", width: 800, height: 600, file_size: 1200 }],
        },
      },
      // 4. Text message replying to a photo -> origin: "reply".
      {
        update_id: 4,
        message: {
          message_id: 4,
          date: 1700000000,
          text: "@mira_one_bot 查这张被回复的图",
          entities: [{ type: "mention", offset: 0, length: 13 }],
          chat,
          from,
          reply_to_message: {
            message_id: 11,
            from: { id: 777, is_bot: false },
            caption: "旧截图说明",
            photo: [{ file_id: "reply_pic", width: 640, height: 480, file_size: 500 }],
          },
        },
      },
      // 5. Image documents (PNG and WebP) replying to bot -> supported.
      {
        update_id: 5,
        message: {
          message_id: 5,
          date: 1700000000,
          caption: "PNG 原图",
          chat,
          from,
          document: { file_id: "doc_png", mime_type: "image/png", file_size: 800 },
          reply_to_message: { message_id: 12, from: { id: 111, is_bot: true } },
        },
      },
      {
        update_id: 6,
        message: {
          message_id: 6,
          date: 1700000000,
          chat,
          from,
          document: { file_id: "doc_webp", mime_type: "image/webp", file_size: 900 },
          reply_to_message: { message_id: 13, from: { id: 111, is_bot: true } },
        },
      },
      // 6. Unsupported types: sticker, GIF (with duplicated document!), video, voice, PDF doc.
      {
        update_id: 7,
        message: {
          message_id: 7,
          date: 1700000000,
          chat,
          from,
          sticker: { file_id: "stk_1" },
        },
      },
      {
        update_id: 8,
        message: {
          message_id: 8,
          date: 1700000000,
          chat,
          from,
          animation: { file_id: "gif_1" },
          document: { file_id: "gif_1", mime_type: "image/jpeg", file_size: 400 },
        },
      },
      {
        update_id: 9,
        message: {
          message_id: 9,
          date: 1700000000,
          caption: "视频配文保留但不带图",
          chat,
          from,
          video: { file_id: "vid_1" },
        },
      },
      {
        update_id: 10,
        message: {
          message_id: 10,
          date: 1700000000,
          chat,
          from,
          voice: { file_id: "voice_1" },
        },
      },
      {
        update_id: 11,
        message: {
          message_id: 11,
          date: 1700000000,
          chat,
          from,
          document: { file_id: "pdf_1", mime_type: "application/pdf", file_size: 400 },
        },
      },
      // 7. GIF document (image/gif) with caption -> text emitted, NO image.
      {
        update_id: 12,
        message: {
          message_id: 12,
          date: 1700000000,
          caption: "动图配文",
          chat,
          from,
          document: { file_id: "gif_doc", mime_type: "image/gif", file_size: 400 },
        },
      },
      // 8. Forum topic root message with photo -> NOT a reply (no reply image, no replyTo*).
      {
        update_id: 13,
        message: {
          message_id: 13,
          date: 1700000000,
          text: "话题内普通文字",
          chat,
          from,
          is_topic_message: true,
          message_thread_id: 50,
          reply_to_message: {
            message_id: 50,
            from: { id: 111, is_bot: true },
            forum_topic_created: { name: "需求" },
            photo: [{ file_id: "reply_pic", width: 640, height: 480, file_size: 500 }],
          },
        },
      },
    ];

    expect(((await h.getCmd("telegram.poll").handler({}, {} as never)) as { ok: boolean }).ok).toBe(true);

    // Zero getFile or file downloads happened during inbound receipt!
    expect(h.requests.filter((r) => r.method === "getFile" || r.method === "downloadFile")).toHaveLength(0);

    expect(events.map((e) => e.messageId)).toEqual(["1", "2", "4", "5", "6", "9", "12", "13"]);

    // 1. Single captioned photo (picked photo_med <= 5 MiB).
    expect(events[0]!.images).toHaveLength(1);
    expect(events[0]!.images![0]).toMatchObject({
      mimeType: "image/jpeg",
      sizeBytes: 1200,
      origin: "message",
    });
    expect(events[0]!.images![0]!.ref).not.toContain("photo_med");
    expect(events[0]!.images![0]!.ref).not.toContain(TOKEN_1);

    // 2. Pure photo replying to bot -> text: "", addressed: true, replyToSenderIsSelf: true.
    expect(events[1]).toMatchObject({
      messageId: "2",
      text: "",
      addressed: true,
      replyToMessageId: "10",
      replyToText: "发我截图看看",
      replyToSenderIsSelf: true,
    });
    expect(events[1]!.images).toHaveLength(1);
    expect(events[1]!.images![0]!.origin).toBe("message");

    // 4. Replied-to image -> origin: "reply".
    expect(events[2]).toMatchObject({
      messageId: "4",
      quoted: true,
      addressed: true,
      replyToMessageId: "11",
      replyToText: "旧截图说明",
    });
    expect(events[2]!.images).toHaveLength(1);
    expect(events[2]!.images![0]).toMatchObject({
      mimeType: "image/jpeg",
      sizeBytes: 500,
      origin: "reply",
    });

    // 5. PNG & WebP documents.
    expect(events[3]!.images![0]).toMatchObject({ mimeType: "image/png", sizeBytes: 800, origin: "message" });
    expect(events[4]).toMatchObject({ text: "", addressed: true });
    expect(events[4]!.images![0]).toMatchObject({ mimeType: "image/webp", sizeBytes: 900, origin: "message" });

    // Video caption & GIF caption keep text with no images.
    expect(events[5]).not.toHaveProperty("images");
    expect(events[6]).not.toHaveProperty("images");
    // Forum topic root message treated as non-reply.
    expect(events[7]).not.toHaveProperty("images");
    expect(events[7]).not.toHaveProperty("replyToMessageId");
    expect(events[7]).not.toHaveProperty("replyToSenderIsSelf");

    // Verify loadInboundImage fetches on demand and returns real bytes + sniffed MIME.
    const p1 = h.getProvider(TELEGRAM_CHANNEL_ID);
    const loadedJpeg = await p1.loadInboundImage(events[0]!.images![0]!.ref, { maxBytes: 2048 });
    expect(loadedJpeg.mimeType).toBe("image/jpeg");
    expect(loadedJpeg.data).toEqual(JPEG_BYTES);

    const loadedPng = await p1.loadInboundImage(events[3]!.images![0]!.ref, { maxBytes: 2048 });
    expect(loadedPng.mimeType).toBe("image/png");
    expect(loadedPng.data).toEqual(PNG_BYTES);

    const loadedWebp = await p1.loadInboundImage(events[4]!.images![0]!.ref, { maxBytes: 2048 });
    expect(loadedWebp.mimeType).toBe("image/webp");
    expect(loadedWebp.data).toEqual(WEBP_BYTES);

    await h.kernel.dispose();
  });

  it("merges media_group_id albums with caption/messageId selection, caps at 4 with droppedImageCount, enforces max-wait, isolates by bot/chat/sender, and clears timers on dispose", async () => {
    const h = createHarness({
      pluginOptions: {
        albumMergeWaitMs: 60,
        albumMergeMaxWaitMs: 140,
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));
    await waitFor(
      () =>
        h.getProvider(TELEGRAM_CHANNEL_ID).status().account === "@mira_one_bot" &&
        h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).status().account === "@mira_two_bot",
    );

    const events1: InboundWithImages[] = [];
    const events2: InboundWithImages[] = [];
    h.getProvider(TELEGRAM_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events1.push(ev as InboundWithImages);
    });
    h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events2.push(ev as InboundWithImages);
    });

    const chat1 = { id: Number(GROUP_1), type: "supergroup" };
    const chat2 = { id: Number(GROUP_2), type: "supergroup" };
    const senderA = { id: 42, is_bot: false, first_name: "Alice" };
    const senderB = { id: 43, is_bot: false, first_name: "Bob" };

    // 6-photo album sent out of order by senderA; caption is on message_id 203.
    // Same media_group_id from senderB in the same group must stay separate!
    // Same media_group_id on bot 2 must stay separate!
    h.bots[TOKEN_1]!.updates = [203, 201, 206, 202, 205, 204].map((mid, idx) => ({
      update_id: idx + 1,
      message: {
        message_id: mid,
        date: 1700000000,
        ...(mid === 203 ? { caption: "相册说明文字" } : {}),
        media_group_id: "grp_shared",
        chat: chat1,
        from: senderA,
        photo: [{ file_id: `a_${mid}`, width: 800, height: 600, file_size: 100 }],
      },
    }));
    h.bots[TOKEN_1]!.updates.push({
      update_id: 20,
      message: {
        message_id: 300,
        date: 1700000000,
        caption: "Bob 同 ID 相册",
        media_group_id: "grp_shared",
        chat: chat1,
        from: senderB,
        photo: [{ file_id: "b_300", width: 800, height: 600, file_size: 100 }],
      },
    });
    h.bots[TOKEN_2]!.updates = [
      {
        update_id: 30,
        message: {
          message_id: 400,
          date: 1700000000,
          caption: "Bot 2 同 ID 相册",
          media_group_id: "grp_shared",
          chat: chat2,
          from: senderA,
          photo: [{ file_id: "c_400", width: 800, height: 600, file_size: 100 }],
        },
      },
    ];

    await h.getCmd("telegram.poll").handler({}, {} as never);
    await h.getCmd("telegram-2.poll").handler({}, {} as never);

    // Wait for album debounce to flush.
    await waitFor(() => events1.length === 2 && events2.length === 1);

    const aliceAlbum = events1.find((e) => e.messageId === "203")!;
    expect(aliceAlbum).toBeDefined();
    expect(aliceAlbum.text).toBe("相册说明文字");
    expect(aliceAlbum.images).toHaveLength(4);
    expect(aliceAlbum.droppedImageCount).toBe(2);
    expect(aliceAlbum.images!.every((i) => i.origin === "message")).toBe(true);

    const bobAlbum = events1.find((e) => e.messageId === "300")!;
    expect(bobAlbum).toBeDefined();
    expect(bobAlbum.text).toBe("Bob 同 ID 相册");
    expect(bobAlbum.images).toHaveLength(1);
    expect(bobAlbum).not.toHaveProperty("droppedImageCount");

    expect(events2[0]).toMatchObject({
      messageId: "400",
      text: "Bot 2 同 ID 相册",
    });
    expect(events2[0]!.images).toHaveLength(1);

    // Hard max-wait cap: keep pushing items faster than debounce window; must still flush by 140ms.
    const beforeCount = events1.length;
    const start = Date.now();
    for (let i = 0; i < 4; i++) {
      h.bots[TOKEN_1]!.updates = [
        {
          update_id: 100 + i,
          message: {
            message_id: 500 + i,
            date: 1700000000,
            ...(i === 0 ? { caption: "上限触发" } : {}),
            media_group_id: "grp_cap",
            chat: chat1,
            from: senderA,
            photo: [{ file_id: `cap_${i}`, width: 100, height: 100, file_size: 50 }],
          },
        },
      ];
      await h.getCmd("telegram.poll").handler({}, {} as never);
      await new Promise((r) => setTimeout(r, 45));
    }
    await waitFor(() => events1.length > beforeCount, 500);
    expect(Date.now() - start).toBeLessThan(350);

    // Captionless group album where one item replies to bot -> emits 1 event with text: "" and both images;
    // unaddressed captionless group album -> emits nothing.
    const beforeAlbumReply = events1.length;
    h.bots[TOKEN_1]!.updates = [
      {
        update_id: 150,
        message: {
          message_id: 601,
          date: 1700000000,
          media_group_id: "grp_unaddressed",
          chat: chat1,
          from: senderA,
          photo: [{ file_id: "u_1", width: 100, height: 100, file_size: 50 }],
        },
      },
      {
        update_id: 151,
        message: {
          message_id: 602,
          date: 1700000000,
          media_group_id: "grp_unaddressed",
          chat: chat1,
          from: senderA,
          photo: [{ file_id: "u_2", width: 100, height: 100, file_size: 50 }],
        },
      },
      {
        update_id: 152,
        message: {
          message_id: 611,
          date: 1700000000,
          media_group_id: "grp_reply",
          chat: chat1,
          from: senderA,
          photo: [{ file_id: "r_1", width: 100, height: 100, file_size: 50 }],
        },
      },
      {
        update_id: 153,
        message: {
          message_id: 612,
          date: 1700000000,
          media_group_id: "grp_reply",
          chat: chat1,
          from: senderA,
          photo: [{ file_id: "r_2", width: 100, height: 100, file_size: 50 }],
          reply_to_message: { message_id: 88, from: { id: 111, is_bot: true }, text: "请发图" },
        },
      },
    ];
    await h.getCmd("telegram.poll").handler({}, {} as never);
    await waitFor(() => events1.length === beforeAlbumReply + 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(events1.length).toBe(beforeAlbumReply + 1);
    expect(events1.at(-1)).toMatchObject({
      messageId: "611",
      text: "",
      addressed: true,
      replyToMessageId: "88",
      replyToText: "请发图",
      replyToSenderIsSelf: true,
    });
    expect(events1.at(-1)!.images).toHaveLength(2);

    // Dispose clears pending album timer so nothing emits after plugin stop.
    const afterCapCount = events1.length;
    h.bots[TOKEN_1]!.updates = [
      {
        update_id: 999,
        message: {
          message_id: 999,
          date: 1700000000,
          caption: "dispose 前入队",
          media_group_id: "grp_dispose",
          chat: chat1,
          from: senderA,
          photo: [{ file_id: "d_1", width: 100, height: 100, file_size: 50 }],
        },
      },
    ];
    await h.getCmd("telegram.poll").handler({}, {} as never);
    await h.kernel.dispose();
    await new Promise((r) => setTimeout(r, 120));
    expect(events1.length).toBe(afterCapCount);
  });

  it("enforces maxBytes abort, magic-byte validation, ref expiry/eviction/cross-bot isolation, caller signal/timeout, and token-free errors", async () => {
    const h = createHarness({
      pluginOptions: {
        imageRefTtlMs: 120,
        imageRefMaxEntries: 2,
        imageDownloadTimeoutMs: 40,
      },
    });
    await h.kernel.reconcile();
    await waitFor(() => Boolean(h.getProvider(TELEGRAM_SECOND_CHANNEL_ID)));

    const bot1 = h.bots[TOKEN_1]!;
    const bot2 = h.bots[TOKEN_2]!;
    bot1.files = {
      ok_jpeg: { filePath: "photos/ok.jpg", fileSize: JPEG_BYTES.byteLength, bytes: JPEG_BYTES },
      stream_big: {
        filePath: "photos/big.jpg",
        fileSize: 50, // lies small; stream sends 1024 bytes without Content-Length
        bytes: new Uint8Array(0),
        omitContentLength: true,
        streamChunks: [new Uint8Array(300), new Uint8Array(300), new Uint8Array(424)],
      },
      meta_big: { filePath: "photos/meta_big.jpg", fileSize: 5000, bytes: JPEG_BYTES },
      spoof_gif: {
        filePath: "documents/fake.png",
        fileSize: GIF_BYTES.byteLength,
        bytes: GIF_BYTES,
        contentType: "image/png",
      },
      spoof_html: {
        filePath: "documents/fake2.jpg",
        fileSize: HTML_BYTES.byteLength,
        bytes: HTML_BYTES,
        contentType: "image/jpeg",
      },
      mislabeled_jpeg: {
        filePath: "documents/real.png",
        fileSize: JPEG_BYTES.byteLength,
        bytes: JPEG_BYTES,
        contentType: "image/png",
      },
      header_big: {
        filePath: "photos/header_big.jpg",
        fileSize: 50,
        bytes: new Uint8Array(600),
      },
      redirect_302: {
        filePath: "photos/redir.jpg",
        fileSize: 100,
        bytes: new Uint8Array(0),
        status: 302,
      },
      http_500: {
        filePath: "photos/err.jpg",
        fileSize: 100,
        bytes: new Uint8Array(0),
        status: 500,
      },
      slow: {
        filePath: "photos/slow.jpg",
        fileSize: 10,
        bytes: new Uint8Array(0),
        hangForever: true,
      },
      extra_1: { filePath: "photos/e1.jpg", fileSize: JPEG_BYTES.byteLength, bytes: JPEG_BYTES },
      extra_2: { filePath: "photos/e2.jpg", fileSize: JPEG_BYTES.byteLength, bytes: JPEG_BYTES },
    };
    bot1.failGetFile = (fid) =>
      fid === "getfile_leak"
        ? `Upstream error at https://api.telegram.org/file/bot${TOKEN_1}/photos/secret.jpg`
        : undefined;
    bot2.files = {
      b2_ok: { filePath: "photos/b2.jpg", fileSize: JPEG_BYTES.byteLength, bytes: JPEG_BYTES },
    };

    const events1: InboundWithImages[] = [];
    const events2: InboundWithImages[] = [];
    h.getProvider(TELEGRAM_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events1.push(ev as InboundWithImages);
    });
    h.getProvider(TELEGRAM_SECOND_CHANNEL_ID).onInbound!((ev) => {
      if (ev.kind === "text") events2.push(ev as InboundWithImages);
    });

    const p1 = h.getProvider(TELEGRAM_CHANNEL_ID);
    const p2 = h.getProvider(TELEGRAM_SECOND_CHANNEL_ID);
    const emitOne = async (
      cmdId: string,
      bot: BotMock,
      chatId: string,
      updateId: number,
      fileId: string,
      asDocMime?: string,
    ) => {
      bot.updates = [
        {
          update_id: updateId,
          message: {
            message_id: updateId,
            date: 1700000000,
            caption: `msg ${updateId}`,
            chat: { id: Number(chatId), type: "supergroup" },
            from: { id: 42, is_bot: false, first_name: "Owner" },
            ...(asDocMime
              ? { document: { file_id: fileId, mime_type: asDocMime, file_size: 100 } }
              : { photo: [{ file_id: fileId, width: 100, height: 100, file_size: 100 }] }),
          },
        },
      ];
      await h.getCmd(cmdId).handler({}, {} as never);
    };

    // 1. Streaming maxBytes exceeded -> aborts fetch signal immediately and throws.
    await emitOne("telegram.poll", bot1, GROUP_1, 1, "stream_big");
    const streamRef = events1.at(-1)!.images![0]!.ref;
    const beforeBig = h.fileDownloads.length;
    await expect(p1.loadInboundImage(streamRef, { maxBytes: 500 })).rejects.toThrow(/maxBytes/);
    expect(h.fileDownloads.length).toBe(beforeBig + 1);
    expect(h.fileDownloads.at(-1)!.aborted).toBe(true);

    // 2. getFile reports file_size > maxBytes -> rejected before download request.
    await emitOne("telegram.poll", bot1, GROUP_1, 2, "meta_big");
    const metaBigRef = events1.at(-1)!.images![0]!.ref;
    const beforeMeta = h.fileDownloads.length;
    await expect(p1.loadInboundImage(metaBigRef, { maxBytes: 500 })).rejects.toThrow(/maxBytes/);
    expect(h.fileDownloads.length).toBe(beforeMeta);

    // 3. Spoofed MIME types (GIF pretending to be PNG, HTML pretending to be JPEG) -> rejected.
    await emitOne("telegram.poll", bot1, GROUP_1, 3, "spoof_gif", "image/png");
    const spoofGifRef = events1.at(-1)!.images![0]!.ref;
    await expect(p1.loadInboundImage(spoofGifRef, { maxBytes: 2048 })).rejects.toThrow(/not a supported image/i);

    await emitOne("telegram.poll", bot1, GROUP_1, 4, "spoof_html", "image/jpeg");
    const spoofHtmlRef = events1.at(-1)!.images![0]!.ref;
    await expect(p1.loadInboundImage(spoofHtmlRef, { maxBytes: 2048 })).rejects.toThrow(/not a supported image/i);

    // Mislabeled allowed image (JPEG bytes with PNG MIME/Content-Type) -> returns sniffed real MIME.
    await emitOne("telegram.poll", bot1, GROUP_1, 40, "mislabeled_jpeg", "image/png");
    const mislabeledRef = events1.at(-1)!.images![0]!.ref;
    const loadedMislabeled = await p1.loadInboundImage(mislabeledRef, { maxBytes: 2048 });
    expect(loadedMislabeled.mimeType).toBe("image/jpeg");

    // Content-Length > maxBytes & 302 redirect rejected without leaking token or Location.
    await emitOne("telegram.poll", bot1, GROUP_1, 41, "header_big");
    const headerBigRef = events1.at(-1)!.images![0]!.ref;
    await expect(p1.loadInboundImage(headerBigRef, { maxBytes: 500 })).rejects.toThrow(/maxBytes/);

    await emitOne("telegram.poll", bot1, GROUP_1, 42, "redirect_302");
    const redirRef = events1.at(-1)!.images![0]!.ref;
    const redirErr = await p1.loadInboundImage(redirRef, { maxBytes: 2048 }).catch((e: Error) => e.message);
    expect(redirErr).toMatch(/redirect/i);
    expect(redirErr).not.toContain(TOKEN_1);

    // 4. Download failure (HTTP 500 and leaking getFile error) must never expose URL or token.
    await emitOne("telegram.poll", bot1, GROUP_1, 5, "http_500");
    const errRef = events1.at(-1)!.images![0]!.ref;
    const httpErr = await p1.loadInboundImage(errRef, { maxBytes: 2048 }).catch((e: Error) => e.message);
    expect(httpErr).toContain("HTTP 500");
    expect(httpErr).not.toContain(TOKEN_1);
    expect(httpErr).not.toContain("/file/bot");

    await emitOne("telegram.poll", bot1, GROUP_1, 6, "getfile_leak");
    const leakRef = events1.at(-1)!.images![0]!.ref;
    const leakErr = await p1.loadInboundImage(leakRef, { maxBytes: 2048 }).catch((e: Error) => e.message);
    expect(leakErr).not.toContain(TOKEN_1);
    expect(leakErr).not.toContain("photos/secret.jpg");

    // 5. Timeout and caller AbortSignal (pre-aborted and mid-flight).
    await emitOne("telegram.poll", bot1, GROUP_1, 7, "slow");
    const slowRef = events1.at(-1)!.images![0]!.ref;
    const timeoutErr = await p1.loadInboundImage(slowRef, { maxBytes: 2048 }).catch((e: Error) => e.message);
    expect(timeoutErr).toMatch(/timed out/i);
    expect(timeoutErr).not.toContain(TOKEN_1);

    const ac = new AbortController();
    ac.abort();
    await expect(
      p1.loadInboundImage(slowRef, { maxBytes: 2048, signal: ac.signal }),
    ).rejects.toThrow(/aborted/i);

    await emitOne("telegram.poll", bot1, GROUP_1, 70, "slow");
    const slowRefMid = events1.at(-1)!.images![0]!.ref;
    const midAc = new AbortController();
    setTimeout(() => midAc.abort(), 10);
    const midErr = await p1
      .loadInboundImage(slowRefMid, { maxBytes: 2048, signal: midAc.signal })
      .catch((e: Error) => e.message);
    expect(midErr).toMatch(/aborted/i);
    expect(midErr).not.toContain(TOKEN_1);

    // 6. Unknown ref & cross-bot ref isolation.
    await expect(p1.loadInboundImage("img_does_not_exist", { maxBytes: 2048 })).rejects.toThrow(/invalid or expired/i);
    await emitOne("telegram-2.poll", bot2, GROUP_2, 8, "b2_ok");
    const bot2Ref = events2.at(-1)!.images![0]!.ref;
    await expect(p1.loadInboundImage(bot2Ref, { maxBytes: 2048 })).rejects.toThrow(/invalid or expired/i);
    expect((await p2.loadInboundImage(bot2Ref, { maxBytes: 2048 })).mimeType).toBe("image/jpeg");

    // Private chat captionless photo emits with text: "" and addressed: true.
    h.bots[TOKEN_2]!.updates = [
      {
        update_id: 200,
        message: {
          message_id: 200,
          date: 1700000000,
          chat: { id: 42, type: "private" },
          from: { id: 42, is_bot: false, first_name: "Owner" },
          photo: [{ file_id: "b2_ok", width: 100, height: 100, file_size: 100 }],
        },
      },
    ];
    await h.getCmd("telegram-2.poll").handler({}, {} as never);
    expect(events2.at(-1)).toMatchObject({
      messageId: "200",
      text: "",
      addressed: true,
    });
    expect(events2.at(-1)!.images).toHaveLength(1);

    // 7. Max entry eviction (maxEntries = 2).
    await emitOne("telegram.poll", bot1, GROUP_1, 9, "ok_jpeg");
    const evictedRef = events1.at(-1)!.images![0]!.ref;
    await emitOne("telegram.poll", bot1, GROUP_1, 10, "extra_1");
    await emitOne("telegram.poll", bot1, GROUP_1, 11, "extra_2");
    const liveRef = events1.at(-1)!.images![0]!.ref;
    await expect(p1.loadInboundImage(evictedRef, { maxBytes: 2048 })).rejects.toThrow(/invalid or expired/i);
    expect((await p1.loadInboundImage(liveRef, { maxBytes: 2048 })).mimeType).toBe("image/jpeg");

    // 8. TTL expiry (120ms).
    await new Promise((r) => setTimeout(r, 150));
    await expect(p1.loadInboundImage(liveRef, { maxBytes: 2048 })).rejects.toThrow(/invalid or expired/i);

    await h.kernel.dispose();
  });
});
