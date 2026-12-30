import { expect, test } from "vitest";
import { mapMessage, splitText } from "../src/map.ts";
import { createMemoryIdMap } from "../src/types.ts";

test("text, photo, voice transcription and unknown senders map to private-chat messages", () => {
  const idMap = createMemoryIdMap();
  const sent = new Map<string, number>();
  const text = mapMessage({
    ids: idMap,
    selfId: 99,
    sent,
    now: 1,
    raw: {
      message_id: 12,
      from_user_id: "u@im.wechat",
      context_token: "ctx",
      create_time_ms: 10_000,
      item_list: [{ type: 1, text_item: { text: " 你好 " } }],
    },
  });
  expect(text.message).toMatchObject({
    chatId: idMap.toInt("user", "u@im.wechat"),
    ts: 10,
    out: false,
    kind: "text",
    text: "你好",
    sender: "Peer",
    mentioned: true,
    replyTo: null,
    origin: "other",
  });
  expect(text.media).toBeUndefined();

  const image = mapMessage({
    ids: idMap,
    selfId: 99,
    sent,
    raw: {
      message_id: 13,
      from_user_id: "u@im.wechat",
      item_list: [
        {
          type: 2,
          image_item: {
            media: {
              encrypt_query_param: "p",
              aes_key: "k",
              encrypt_type: 1,
            },
            aeskey: "00112233445566778899aabbccddeeff",
          },
        },
      ],
    },
  });
  expect(image.message.kind).toBe("photo");
  expect(image.media).toEqual({
    kind: "photo",
    media: { encrypt_query_param: "p", aes_key: "k", encrypt_type: 1 },
    imageKey: "00112233445566778899aabbccddeeff",
  });

  const voice = mapMessage({
    ids: idMap,
    selfId: 99,
    sent,
    raw: {
      message_id: 14,
      from_user_id: "u@im.wechat",
      item_list: [
        {
          type: 3,
          voice_item: {
            text: "我下午三点到",
            media: { encrypt_query_param: "v" },
          },
        },
      ],
    },
  });
  expect(voice.message).toMatchObject({ kind: "voice", text: "我下午三点到" });
});

test("our BOT echo reuses the send id and is marked self-rpc", () => {
  const idMap = createMemoryIdMap();
  const sendId = idMap.toInt("send", "client-1");
  const sent = new Map([["client-1", sendId]]);
  const echo = mapMessage({
    ids: idMap,
    selfId: idMap.toInt("bot", "bot@im.bot"),
    sent,
    raw: {
      message_id: 99,
      message_type: 2,
      from_user_id: "bot@im.bot",
      to_user_id: "u@im.wechat",
      client_id: "client-1",
      item_list: [{ type: 1, text_item: { text: "嗯" } }],
    },
  });
  expect(echo.message).toMatchObject({
    id: sendId,
    out: true,
    sender: "WeChat Bot",
    origin: "self-rpc",
    senderId: idMap.toInt("bot", "bot@im.bot"),
  });
  expect(
    mapMessage({
      ids: idMap,
      selfId: 1,
      sent,
      raw: {
        message_id: 100,
        message_type: 2,
        from_user_id: "bot@im.bot",
        to_user_id: "u@im.wechat",
        client_id: "other-client",
        item_list: [],
      },
    }).message.origin,
  ).toBe("other");
});

test("long text splits at 2000 code points on paragraph, line, space, then hard boundaries", () => {
  expect(splitText("short")).toEqual(["short"]);
  const paragraph = `${"a".repeat(1999)}\n\n${"b".repeat(10)}`;
  expect(splitText(paragraph)).toEqual(["a".repeat(1999), "b".repeat(10)]);
  const hard = "x".repeat(4001);
  expect(splitText(hard)).toEqual(["x".repeat(2000), "x".repeat(2000), "x"]);
  const emoji = `${"😀".repeat(1999)} 😀`;
  expect(Array.from(splitText(emoji)[0]!)).toHaveLength(1999);
  expect(splitText("")).toEqual([]);
});
