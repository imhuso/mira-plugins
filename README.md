English | [简体中文](README.zh-CN.md)

# Mira plugins

Optional plugins for [Mira](https://github.com/imhuso/mira). Each directory is one plugin.

| Plugin | Purpose |
|---|---|
| [`models-magpie`](models-magpie/README.md) | Use models from a local Magpie gateway |
| [`models-ccswitch`](models-ccswitch/README.md) | Import model services configured in CC Switch |
| [`memory-hindsight`](memory-hindsight/README.md) | Store long-term memory in a Hindsight service |
| [`telegram`](telegram/README.md) | Connect a Telegram Bot for notifications and remote control |
| [`weixin`](weixin/README.md) | Connect a personal WeChat chat via QR login for remote control |
| [`secretary`](secretary/README.md) | Enable the optional cross-project Secretary role built into Mira Core |

## Install, update, remove

Plugins are off until you enable them. `--enable` turns one on as it is installed; otherwise run `mira plugin enable <id>`.

```sh
mira plugin add imhuso/mira-plugins/models-magpie --enable
mira plugin update models-magpie   # without an ID: all installed plugins
mira plugin remove models-magpie   # settings and stored keys are kept
```

Plugins run with your user permissions. Install only what you trust.

## More

- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)
- [MIT License](LICENSE). Licences of the third-party packages bundled into a plugin are in its `dist/THIRD_PARTY_NOTICES.txt`.
