# WeChat

Connects your personal WeChat account via WeChat's official ClawBot (iLink Bot) as a two-way remote chat and companion action channel (`weixin`):

- **Scan to bind yourself**: No developer AppID or server setup required. Scan and confirm with WeChat on your phone to store login credentials in the system keychain and automatically bind your own private chat (the bot is visible only to the account that scanned).
- **Chat with Secretary on the go**: Dispatch cross-project tasks and ask for progress updates directly in your WeChat private chat, and receive Secretary summaries when tasks finish. Also supports `/session <session-id>` and `/secretary` to switch the target conversation.
- **Numbered commands for pending items**: Because the WeChat Bot protocol does not support inline buttons or editing sent messages, pending items are formatted as text cards with short sequence numbers. Reply with `批1` (approve item 1) or `拒1` (reject item 1)—the text-card parser currently accepts only Chinese approve/reject prefixes—or use numeric option replies such as `1.1` / `1.2` to confirm actions or answer questions.

## Requirements

A personal WeChat account on a phone, to scan the QR code. Chatting with Secretary also needs the [`secretary`](https://github.com/imhuso/mira-plugins/tree/main/secretary) plugin; without it, pick a session with `/session <session-id>`.

## Install

```sh
mira plugin add imhuso/mira-plugins/weixin --enable
```

## Settings

| Field | Default | Description |
|---|---|---|
| `apiBaseUrl` | `https://ilinkai.weixin.qq.com` | iLink Bot API base URL |
| `readonlyMode` | `false` | Rehearsal mode for local testing: blocks all outbound messages |

Change one with `mira plugin settings set weixin <field> <value>`.

## Protocol Notes and Recommendations

- **Proactive push window**: The WeChat protocol requires outbound messages to carry a session token from the most recent inbound interaction. If you have not messaged the bot in WeChat for a long time, proactive pushes may temporarily fail to deliver; send any message to the bot in WeChat to restore delivery immediately.
- **Re-scan on session expiry**: When the WeChat server reports that the login session has expired, the channel status shows **Re-scan required**. Run QR binding again to reconnect.
- **Recommended setup**: WeChat works well for casual everyday chat, task dispatch, and quick replies; for time-sensitive passive alerts, consider also enabling iOS push notifications or Telegram.

## CLI Commands

```bash
mira remote-control bind weixin
mira remote-control status
mira remote-control test weixin
mira remote-control unbind weixin
```
