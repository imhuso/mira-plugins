# Telegram

Connects a Telegram Bot as both an external notification channel and a two-way remote control channel (`telegram`) for Mira:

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

Change one with `mira plugin settings set telegram <field> <value>`.

## Configuration and Binding

1. Create a bot via `@BotFather` and copy its **Bot Token**. In **Settings → Remote Access & Devices**, configure the token (stored only in the system keychain), or run `mira telegram setToken --key-stdin`. Message polling starts automatically once the token is configured.
2. In the same dialog, generate a one-time bind code valid for 10 minutes (or run `mira remote-control bind telegram`).
3. Open a private chat with the bot in Telegram and send `/start <bind-code>` to finish binding (messages and button callbacks from unbound chats are ignored automatically).

## Group Topic Routing

When bound to a group with Topics enabled, the bot automatically creates three forum topics—**Needs decision** (created in Telegram with the literal Chinese title `待决策`), **Secretary** (`秘书`), and **Activity** (`动态`): approvals, questions, and unattended blocker cards go to **Needs decision**, Secretary chat and reports go to **Secretary**, and failure and reminder notifications go to **Activity**. Messages posted in **Secretary** or the main General topic are routed to Secretary as usual; plain messages in the other two topics receive a prompt directing you to the **Secretary** topic. The bot requires the **Manage Topics** admin permission, or messages fall back to the main topic. Deleted topics are recreated automatically on the next send, or you can click **Rebuild topics** / run `mira remote-control topics sync telegram`. Private chats and non-topic groups stay in single-conversation mode.

## Chat Commands

- Send any message directly: Routed to the global Secretary conversation by default.
- `/session <session-id>`: Switch the active target to a specific project session.
- `/secretary`: Switch back to the global Secretary session.
- `/status`: Show the current target session and pending item count.
- `/clear`: Clear the Secretary conversation (opens a fresh empty Secretary session and archives the previous one) and delete messages in this chat. Prompts with **Confirm clear / Cancel** buttons; tap confirm within 60 seconds to execute (or reply `/clear confirm`; `/clear 确认` is also accepted). The previous Secretary session can be restored from archived threads; Telegram only permits deleting messages newer than 48 hours, so older messages remain.

## CLI Commands

```bash
mira telegram setToken --key-stdin
mira telegram test
mira remote-control bind telegram
mira remote-control status
mira remote-control test telegram
mira remote-control topics get telegram
mira remote-control topics sync telegram
```
