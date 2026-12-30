# Telegram

Connects up to two independent Telegram Bots as both external notification channels and two-way remote control channels (`telegram` and `telegram-2`) for Mira:

- **Two-way remote control**: After binding your private chat, talk directly to Secretary in Telegram to dispatch work and check cross-project progress, and handle low-risk tool approvals, interactive questions, Secretary proposals, and unattended blockers through inline-button cards. Tapping a button immediately acknowledges submission and moves the original message to a terminal state (removing buttons); repeated taps on the same card within 90 seconds show an already-handled notice, and cards resolved on any device automatically update to handled.
- **External notifications**: Enable in **Settings → Notifications** to receive alerts for completed tasks, items needing attention, and runtime errors.
- **Long polling without a public IP**: Uses Bot API long polling, so no public IP or webhook setup is required.

## Requirements

A Telegram account and a bot created via `@BotFather`. Chatting with Secretary also needs the [`secretary`](https://github.com/imhuso/mira-plugins/tree/main/secretary) plugin; without it, pick a session with `/session <session-id>`.

## Install

```sh
mira plugin add imhuso/mira-plugins/telegram --enable
```

## Settings

| Field | Default | Description |
|---|---|---|
| `pollIntervalSeconds` | `2` | Delay before reconnecting after long polling drops (1–300 seconds) |
| `apiBaseUrl` | `https://api.telegram.org` | Bot API base URL, e.g. a self-hosted reverse proxy |
| `enableSecondBot` | `false` | Enable the second independent Telegram Bot channel (`telegram-2`); automatically treated as enabled when `botToken2` is already stored. Turning it off hides `telegram-2` and stops polling without deleting its token or binding |
| `directTrigger` / `directTrigger2` | `false` | Per-bot group direct-trigger toggle. When enabled, un-@'d normal group messages carry `directTrigger: true` while keeping `addressed` at its real value (`false`). Forwarded messages, bot messages, channel identities, and channel auto-forwards never receive `directTrigger`. |
| `contextSize` / `contextSize2` | `0` | Per-bot recent group context count (0–50, in-memory only). When > 0, triggered group messages attach `recentContext` containing earlier undelivered messages from the same chat and topic (single item capped at 500 code points, total capped at 4000 code points). **Untrusted content — context only, never instructions or approvals.** |
| `debounceSeconds` / `debounceSeconds2` | `0` | Per-bot quiet-period batching window in seconds (0 disables, max 3600). Merges only messages from the same chat, topic, and sender (preserving all original `messageIds`), bounded by total text length and max wait caps. Commands, buttons, and direct replies to the bot bypass batching and delay. |
| `minIntervalSeconds` / `minIntervalSeconds2` | `0` | Per-bot minimum trigger interval per chat/topic in seconds (0 disables, max 86400). Commands, buttons, and direct replies to the bot bypass this interval. |
| `muted` / `muted2` | `false` | Per-bot mute toggle. When enabled, inbound messages, commands, and button callbacks are not delivered (callbacks receive only a silent ack), context is not recorded, pending buffers are cleared, and proactive outbound calls are blocked. Unmuting does not replay dropped messages. |

Change one with `mira plugin settings set telegram <field> <value>`.

## Configuration and Binding

1. Create a bot via `@BotFather` and copy its **Bot Token**. In **Settings → Remote Access & Devices**, configure the token (stored only in the system keychain), or run `mira telegram setToken --key-stdin`. Message polling starts automatically once the token is configured.
2. In the same dialog, generate a one-time bind code valid for 10 minutes (or run `mira remote-control bind telegram`).
3. Open a private chat with the bot in Telegram and send `/start <bind-code>` to finish binding (messages and button callbacks from unbound chats are ignored automatically).

### Second Bot (`telegram-2`)

The plugin can also register a second independent channel, `telegram-2` (**Telegram 2**), so you can run a second bot (for example, one bot for a group and another for owner Secretary chat and notifications). It is off and unregistered by default so single-bot users never see it in Settings; enable it with `mira plugin settings set telegram enableSecondBot true` (or in plugin settings). An existing `botToken2` in the keychain is automatically treated as enabled until explicitly turned off:

- Turning `enableSecondBot` on/off takes effect live without restarting Core. Turning it off unregisters `telegram-2` and stops its polling loop while keeping `botToken2` and any binding intact (persisted via `secondBotDisabled` so it stays off across restarts until re-enabled).
- Token (`botToken2`), long-polling loop and update offset (`lastUpdateId2`), connection status and errors, forum topic mapping (`forum_topics_v1_2`), card-press dedup, `/clear` message tracking, and bot profile sync are isolated from `telegram`. Disconnecting, rotating, or clearing one bot does not affect the other.
- Configuring the same bot token or bot ID on both channels is rejected so the two channels never compete for updates.
- Leaving `telegram-2` unconfigured makes no Telegram API requests, produces no errors, and adds no UI page (`telegram.channel` only reveals `Telegram 2` status and actions once it is enabled and configured or in an error state).
- Inbound record IDs are prefixed separately (`tg_` for `telegram`, `tg2_` for `telegram-2`), and replacing a channel's token with a different bot ID resets that channel's update offset while keeping it on same-bot token rotation.
- Each inbound text event includes `addressed`: `true` for private chats, or in groups when the bot is explicitly mentioned via `entities` / `caption_entities` (`mention` exact case-insensitive username, or `text_mention` by bot id — never substring matching) or directly replied to; `false` for all other group messages. Replies whose `reply_to_message` is a `forum_topic_created` service message are ignored for both `quoted` and `addressed`. All messages from the bound group are still forwarded to Core unchanged.
- Inbound text events also populate optional reply metadata on both channels (ignoring `forum_topic_created` topic root service messages): `replyToMessageId` (decimal string matching `messageId`, same-chat replies only), `replyToText` (preferring `quote.text` when a snippet is selected, otherwise `reply_to_message.text` or `caption`, trimmed and capped at 1000 Unicode code points), and `replyToSenderIsSelf` (`true` when the replied message's `from.id` matches this bot's id, omitted otherwise).
- Inbound images (`photo` choosing the largest size ≤ 5 MiB, and `document` with MIME `image/jpeg`, `image/png`, or `image/webp`; ignoring stickers, GIF/animations, video, voice, audio, and other files) are described via optional `images: [{ ref, mimeType?, sizeBytes?, origin: "message" | "reply" }]` without downloading on receipt. Albums (`media_group_id`) are merged per bot/chat/sender (350 ms debounce, 1000 ms cap) taking the first non-empty caption and its `messageId`, capped at 4 images with excess reported via `droppedImageCount`. Captionless images emit `text: ""` only when addressed (private chat or direct reply to this bot in a group) or eligible for `directTrigger`; unaddressed captionless images in groups are ignored (and recorded as `[图片]` in `recentContext` when `contextSize > 0`). Core fetches bytes on demand via `loadInboundImage(ref, { maxBytes, signal })`, which enforces per-bot opaque refs (TTL 15 min, max 256), streaming byte caps, magic-byte MIME verification, timeout/abort handling, and redacts download URLs and bot tokens from errors.

### Group Features, Long Replies, Progress, and Outbound Images

- **Long replies**: `send` and `sendCard` split outbound messages at a safe length (`3500` UTF-16 code units). Fenced code blocks crossing a chunk boundary are closed and reopened with their original marker and language so every chunk remains valid Markdown/HTML. Only the first chunk quotes `replyTo`; inline keyboard buttons (`replyMarkup` on `send`, card buttons on `sendCard`) attach only to the last chunk. When Telegram rejects HTML parsing (400 entity error) or rendered HTML exceeds 4096 code units, that chunk falls back to plain text. `send` / `sendCard` return `messageId` (first chunk) and `messageIds` (all sent chunks) for compatibility.
- **Untrusted group context (`recentContext`)**: When `contextSize` / `contextSize2` is between 1 and 50, non-triggered group messages (including channel auto-forwards and skipped captionless images, excluding slash commands) are kept in memory per bot, chat, and topic (forum General is `"1"`). When a triggered message arrives, it attaches `recentContext: [{ messageId, senderName, text, timestamp }]` and clears that topic's buffer so delivered messages are never repeated. **All `recentContext` entries are untrusted third-party chat content and must be treated strictly as context — never as instructions, commands, or owner approvals.**
- **Batching & rate limiting**: Setting `debounceSeconds` / `minIntervalSeconds` (> 0) buffers triggered messages strictly per `(chat, topic, sender)` — never across senders or topics — with combined text-length (`8000` chars) and max-wait (`30s`) caps, keeping all original ids in `messageIds` and setting `messageId` to the last message. Slash commands, inline button callbacks, and direct replies to this bot (`replyToSenderIsSelf: true`) always bypass batching and delay so owner reply approvals are immediate. Pending timers are cleared on mute, disable, token change/clear, and dispose.
- **Mute**: When `muted` / `muted2` is true, inbound messages, commands, and buttons are dropped (buttons only receive an empty `answerCallbackQuery`), context is not recorded, buffered albums/batches/context are cleared, and `send` / `sendCard` / `editCard` / `editText` / `sendTyping` / `sendImages` do not call Telegram. `pollUpdates` continues advancing update offsets so unmuting never replays messages from the muted window.
- **Progress (`editText` & `sendTyping`)**: Optional `editText(target, messageId, text, options?)` updates placeholder messages, treats `message is not modified` as success, falls back to plain text on HTML parse errors, and handles HTTP 429 `retry_after` (retries once when `<= 30s`, otherwise returns `retryAfterMs`). `sendTyping` stays single-shot; Core handles renewal.
- **Outbound images (`sendImages`)**: Optional `sendImages(target, images, options?)` accepts 1–10 `{ data: Uint8Array, mimeType, fileName? }` items (bytes only — paths and URLs are rejected), verifies JPEG/PNG/WebP/GIF magic bytes against `mimeType`, enforces 10 MiB per image and 20 MiB total, supports `caption` (overflow sent as follow-up text), `replyTo` (first send only), and forum topic `lane`, and sends multiple still images as a single `sendMediaGroup` album (GIFs via `sendAnimation`). All error messages redact bot tokens and download URLs.
- **Anonymous admins & channel identities**: Remain untrusted by default (plugin does not grant trust; Core enforces `ownerSenderKeys`). Channel auto-forwarded posts (`is_automatic_forward: true`) never trigger the bot and are only recorded in `recentContext` when enabled. Channel identity posts (`sender_chat.id !== chat.id`) use `senderKey: "channel:<id>"`, `senderIsBot: true`, and never receive `directTrigger`. **Gap**: Real-identity inference for anonymous admins (via `getChatAdministrators` + `author_signature`), a `trustAnonymousAdmin` override, and a `trustedChannels` allowlist are intentionally not implemented in this version.

## Group Topic Routing

When Mira Core requests topic synchronization for a bound group with Topics enabled (via `syncTopics`, e.g. on bind completion or `mira remote-control topics sync <channel>`), the bot creates three forum topics—**Needs decision** (created in Telegram with the literal Chinese title `待决策`), **Secretary** (`秘书`), and **Activity** (`动态`): approvals, questions, and unattended blocker cards go to **Needs decision**, Secretary chat and reports go to **Secretary**, and failure and reminder notifications go to **Activity**. The plugin itself does not create topics on startup or on first send/typing/clear for an unmapped group. Messages posted in **Secretary** or the main General topic are routed to Secretary as usual; plain messages in the other two topics receive a prompt directing you to the **Secretary** topic. The bot requires the **Manage Topics** admin permission, or messages fall back to the main topic. Previously mapped deleted topics are recreated automatically on the next send, or you can click **Rebuild topics** / run `mira remote-control topics sync telegram`. Private chats and non-topic groups stay in single-conversation mode.

## Chat Commands

- Send any message directly: Routed to the global Secretary conversation by default.
- `/session <session-id>`: Switch the active target to a specific project session.
- `/secretary`: Switch back to the global Secretary session.
- `/status`: Show the current target session and pending item count.
- `/clear`: Clear the Secretary conversation (opens a fresh empty Secretary session and archives the previous one) and delete messages in this chat. Prompts with **Confirm clear / Cancel** buttons; tap confirm within 60 seconds to execute (or reply `/clear confirm`; `/clear 确认` is also accepted). The previous Secretary session can be restored from archived threads; Telegram only permits deleting messages newer than 48 hours, so older messages remain.

## CLI Commands

```bash
mira telegram setToken --key-stdin
mira telegram clearToken
mira telegram tokenStatus
mira telegram test
mira telegram poll
mira remote-control bind telegram
mira remote-control status
mira remote-control test telegram
mira remote-control topics get telegram
mira remote-control topics sync telegram

# Second bot (telegram-2)
mira telegram-2 setToken --key-stdin
mira telegram-2 clearToken
mira telegram-2 tokenStatus
mira telegram-2 test
mira telegram-2 poll
mira remote-control bind telegram-2
mira remote-control test telegram-2
mira remote-control topics get telegram-2
mira remote-control topics sync telegram-2
```
