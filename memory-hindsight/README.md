# Hindsight Memory (memory-hindsight)

Long-term memory backend connecting to a local or remote Hindsight service, supporting per-project banks or a shared global bank.

## Requirements

A running Hindsight service that Mira can reach.

## Install

```sh
mira plugin add imhuso/mira-plugins/memory-hindsight --enable
mira memory config set provider hindsight
```

## Settings

| Field | Default | Description |
|---|---|---|
| `apiUrl` | `http://localhost:8888` | Hindsight HTTP API base URL |

The provider also declares `apiUrl` as an option, stored in Mira config at `memory.hindsight.apiUrl` (`mira memory config set hindsight.apiUrl <url>`). The value saved there is used first, then the plugin's own `apiUrl` setting (`mira plugin settings set memory-hindsight apiUrl <url>`), then `http://localhost:8888`.

While Hindsight is the active memory provider and you have not set your own values, Mira uses per-project scoping, retains every 5 turns and allows 60 seconds for recall.

## Capabilities

- **Deduplicated retain (`retain`)**: Writes to Hindsight, where the server deduplicates entries and builds a knowledge graph.
- **Semantic recall (`recall`)**: Recalls past facts by semantic relevance.
- **Model reflection (`reflect`)**: Calls Hindsight `/reflect` to synthesize multiple memories and answer questions.
- **Long-term mental models (`mentalModels`)**: Reads `/mental-models` as background knowledge at session start.
- **List and forget (`list` / `forget`)**: Paginates stored memories and invalidates specified entries.
