/** Bundles each plugin and its @mira/* contracts into a single `<plugin>/dist/index.js`. */
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
// Bun labels bundled modules with paths relative to the working directory; keep
// the location of the Mira checkout out of the committed output.
const miraPrefix = `// ${path.relative(process.cwd(), fs.realpathSync(path.join(root, ".mira")))}/`;

/** Licence texts of the third-party packages whose code ended up in a bundle. */
function thirdPartyNotices(inputs: string[]): string {
  const notices = new Map<string, string>();
  for (const input of inputs) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (!match) continue;
    const dir = path.resolve(match[1]!);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const name = `${pkg.name}@${pkg.version}`;
    if (notices.has(name)) continue;
    const texts = fs
      .readdirSync(dir)
      .filter((file) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(file))
      .sort()
      .map((file) => fs.readFileSync(path.join(dir, file), "utf8").replaceAll("\r\n", "\n").trim());
    const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const fallback = `No licence file in the package.\nDeclared licence: ${pkg.license ?? "none"}\nRepository: ${repository ?? "none"}`;
    notices.set(name, texts.join("\n\n") || fallback);
  }
  const sections = [...notices.keys()]
    .sort()
    .map((name) => `${"=".repeat(72)}\n${name}\n${"=".repeat(72)}\n\n${notices.get(name)}\n`);
  return `Third-party packages bundled into index.js.\n\n${sections.join("\n")}`;
}

for (const id of fs.readdirSync(root)) {
  const entry = path.join(root, id, "src", "index.ts");
  if (!fs.existsSync(entry)) continue;
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: path.join(root, id, "dist"),
    target: "bun",
    format: "esm",
    metafile: true,
  });
  if (!result.success) throw new AggregateError(result.logs, `Failed to build ${id}`);
  for (const output of result.outputs) {
    const code = await output.text();
    await Bun.write(output.path, code.replaceAll(miraPrefix, "// .mira/"));
  }
  const inputs = Object.values(result.metafile!.outputs).flatMap((output) => Object.keys(output.inputs));
  await Bun.write(path.join(root, id, "dist", "THIRD_PARTY_NOTICES.txt"), thirdPartyNotices(inputs));
  console.log(`built ${id}`);
}
