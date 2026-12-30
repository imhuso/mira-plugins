/** An in-memory Bot API plus builders for the updates used by the group binding tests. */

export const FAKE_BOT_ID = 111;
export const FAKE_BOT_TOKEN = `${FAKE_BOT_ID}:fake-token`;
export const FAKE_BOT_USERNAME = "mira_test_bot";

interface FakeCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

export interface FakeTelegram {
  /** Delivered by the next `getUpdates` call. */
  readonly updates: unknown[];
  readonly calls: FakeCall[];
  readonly fetchImpl: typeof fetch;
  /** Chat ids the bot has left. */
  left(): string[];
}

export function createFakeTelegram(): FakeTelegram {
  const updates: unknown[] = [];
  const calls: FakeCall[] = [];
  let nextMessageId = 5000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = /\/bot[^/]+\/([^/?#]+)/.exec(String(input))?.[1] ?? "";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ method, body });
    let result: unknown = true;
    if (method === "getMe") {
      result = {
        id: FAKE_BOT_ID,
        is_bot: true,
        first_name: "Mira",
        username: FAKE_BOT_USERNAME,
      };
    } else if (method === "getUpdates") {
      result = updates.splice(0);
    } else if (method === "sendMessage") {
      result = {
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(body.chat_id), type: "supergroup" },
        text: String(body.text),
      };
    }
    return Response.json({ ok: true, result });
  }) as typeof fetch;
  return {
    updates,
    calls,
    fetchImpl,
    left: () => calls.filter((c) => c.method === "leaveChat").map((c) => String(c.body.chat_id)),
  };
}

let updateId = 1;

export function groupMessage(
  chatId: string,
  text: string,
  overrides: Record<string, unknown> = {},
): { update_id: number; message: Record<string, unknown> } {
  const id = updateId++;
  return {
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: Number(chatId), type: "supergroup", title: "Team" },
      from: { id: 42, is_bot: false, first_name: "Owner" },
      text,
      ...overrides,
    },
  };
}

/** The bot being added to a group; `atMs` is when Telegram says it happened. */
export function botJoined(chatId: string, atMs: number): unknown {
  const user = { id: FAKE_BOT_ID, is_bot: true, first_name: "Mira" };
  return {
    update_id: updateId++,
    my_chat_member: {
      chat: { id: Number(chatId), type: "supergroup", title: "Team" },
      from: { id: 42, is_bot: false, first_name: "Owner" },
      date: Math.floor(atMs / 1000),
      old_chat_member: { status: "left", user },
      new_chat_member: { status: "member", user },
    },
  };
}
