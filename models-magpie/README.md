# Magpie Local Gateway (`models-magpie`)

Automatically discovers and connects to a locally running **Magpie** AI gateway, supporting multi-upstream model aggregation, pinned routing groups (`auto/*` / `group/*`), and automatic protocol matching by model family.

> [!NOTE]
> If the active runtime has already registered a native Magpie provider, this plugin automatically yields to avoid duplicate entries in the model picker.

## Requirements

A Magpie gateway running on this computer, or one reachable at the `baseUrl` you set.

## Install

```sh
mira plugin add imhuso/mira-plugins/models-magpie --enable
```

## Features

- **Zero-config discovery**: When `baseUrl` is unset, reads the address in `~/.config/magpie/gateway.json`, then falls back to common `127.0.0.1` ports (`3425`, `8317`, `8080`, `3000`, `8787`).
- **Smart protocol dispatch**:
  - Claude family (including routing groups such as `auto/claude-opus-5.5`) -> `anthropic-messages`
  - OpenAI / GPT / Codex family -> `openai-responses`
  - All other upstream models -> `openai-completions`
- **Keychain authentication**: Reads `secret://magpie` from the system keychain (can be bound to a gateway key via CLI).

## Quick Setup

```bash
# Generate a gateway key, then store it in Mira (paste it on stdin)
magpie gateway-key add mira
mira secret set magpie --value-stdin
```

## Settings

| Field | Default | Description |
|---|---|---|
| `baseUrl` | `""` (auto-detect) | Magpie gateway URL, e.g. `http://127.0.0.1:3425/v1` |
| `secretId` | `"magpie"` | Keychain secret ID |
| `apiOverride` | `""` | Force a single protocol for all models (leave empty for automatic per-model selection) |
