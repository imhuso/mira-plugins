# Contributing

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

You need [Bun](https://bun.sh) and a Mira checkout, by default in `../mira`. Plugins compile against its `@mira/*` contract packages.

```sh
MIRA_DIR=/path/to/mira bun run setup
```

To try a plugin from your working copy:

```sh
mira plugin add ./models-magpie --enable
```

## Before a pull request

```sh
bun run check   # typecheck, tests, build
```

Mira loads the bundled `dist/index.js` and never runs a build, so commit the rebuilt `dist` together with the source change. Each plugin's `README.md` is bundled into it, so README edits need a rebuild too.
