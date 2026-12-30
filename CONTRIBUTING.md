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

## Localization

- Manifest `name`, `description`, `readme`, Zod `.describe()` strings, and command descriptions are written in English by default.
- Put translations in `<plugin>/locales/en.json` and `<plugin>/locales/zh-CN.json` and pass them through `locales: { en, "zh-CN": zhCN }`. Both files must have identical keys (`name`, `description`, `settings.<field>.{label,description,options.<value>}`, `messages.<key>`), and `en.json` must not contain Chinese text.
- Read runtime UI text with `ctx.t(key, params)` (placeholders `{{name}}`) when rendering or executing, not cached at module load or `apply()` time. Plugins that call `ctx.t` declare `api: "^1.1"`; plugins that only provide `locales` keep `api: "^1"`.
- If a plugin has a Chinese README, keep English as `README.md`, put Chinese in `README.zh-CN.md`, and pass it as `locales["zh-CN"].readme`.
