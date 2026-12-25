import * as fs from "node:fs";
import * as path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "markdown-text-module",
      enforce: "pre",
      load(id) {
        const file = id.split("?")[0] ?? id;
        if (!file.endsWith(".md")) return null;
        return `export default ${JSON.stringify(fs.readFileSync(file, "utf8"))};`;
      },
    },
  ],
  resolve: {
    alias: [
      {
        find: /^@mira\/([a-z-]+)$/,
        replacement: `${path.resolve(import.meta.dirname, ".mira/packages")}/$1/src/index.ts`,
      },
    ],
  },
  test: { include: ["*/test/**/*.test.ts"], environment: "node", testTimeout: 15_000 },
});
