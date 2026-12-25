# CC Switch Import (`models-ccswitch`)

Imports the model services configured in CC Switch on this computer into Mira. It is only useful if you use CC Switch.

## Requirements

CC Switch installed and configured on the same computer.

## Settings

None.

## Install

```sh
mira plugin add imhuso/mira-plugins/models-ccswitch --enable
```

## Usage

Open the **CC Switch** page, then pick the services to import or import them all.

The command line works too:

```sh
mira ccswitch discover
mira ccswitch import
```

## What it reads

- `~/.cc-switch/cc-switch.db`: service names, addresses, keys and models (read only).
- When refreshing an imported Claude service, `~/.claude/settings.json` and the local Claude command line program, to fill in model names.

Keys are written to the system keychain only when you import or sync. They are never shown on the page or in command output.

## Sync and disable

While the plugin is enabled, refreshing an imported service takes its name, address and key from CC Switch and keeps the models you added yourself.

After you disable it, those files are no longer read. Imported services and keys keep working.
