import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelInfo } from "@mira/model-api";

export interface CcSwitchDiscoveredProvider {
  readonly key: string;
  readonly ccSwitchId: string;
  readonly appType: string;
  readonly name: string;
  readonly suggestedId: string;
  readonly suggestedLabel: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
  readonly isCurrent: boolean;
  readonly category?: string;
  readonly models: readonly ModelInfo[];
  readonly alreadyImported?: boolean;
}

export interface CcSwitchDiscoverResult {
  readonly found: boolean;
  readonly dbPath: string;
  readonly providers: readonly CcSwitchDiscoveredProvider[];
}

export interface CcSwitchImportOptions {
  readonly dbPath?: string;
  readonly homeDir?: string;
  /** Optional list of `key` (`appType:ccSwitchId`) or `suggestedId` values to import. */
  readonly ids?: readonly string[];
  /** When true, only import providers marked `is_current = 1` in CC Switch. */
  readonly currentOnly?: boolean;
  /** When true, update already-imported manual providers with CC Switch settings. */
  readonly overwrite?: boolean;
}

export interface CcSwitchImportEntryResult {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly appType: string;
  readonly api: string;
  readonly baseUrl: string;
}

export interface CcSwitchImportError {
  readonly key: string;
  readonly id: string;
  readonly error: string;
}

export interface CcSwitchImportResult {
  readonly found: boolean;
  readonly dbPath: string;
  readonly imported: readonly CcSwitchImportEntryResult[];
  readonly updated: readonly CcSwitchImportEntryResult[];
  readonly skipped: readonly CcSwitchImportEntryResult[];
  readonly errors: readonly CcSwitchImportError[];
}

export interface CcSwitchModelServiceLike {
  listProviders(): Promise<readonly { readonly id: string; readonly readOnly?: boolean }[]>;
  addManualProvider(input: {
    readonly id: string;
    readonly label?: string;
    readonly api: string;
    readonly baseUrl: string;
    readonly apiKey?: string;
    readonly models?: readonly ModelInfo[];
  }): Promise<unknown>;
  updateManualProvider(input: {
    readonly id: string;
    readonly label?: string;
    readonly api?: string;
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly models?: readonly ModelInfo[];
  }): Promise<unknown>;
}

interface RawCcSwitchProviderRow {
  readonly id: string;
  readonly app_type: string;
  readonly name: string;
  readonly category: string | null;
  readonly is_current: number;
  readonly settings_config: string;
}

interface ParsedCcSwitchCandidate {
  readonly key: string;
  readonly ccSwitchId: string;
  readonly appType: string;
  readonly name: string;
  readonly suggestedId: string;
  readonly suggestedLabel: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly isCurrent: boolean;
  readonly category?: string;
  readonly models: readonly ModelInfo[];
}

const APP_TYPE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude",
  "claude-desktop": "Claude Desktop",
  codex: "Codex",
  gemini: "Gemini",
  grokbuild: "Grok",
  opencode: "OpenCode",
  hermes: "Hermes",
  mcode: "MCode",
  pi: "PI",
};

/** Resolves the default CC Switch SQLite database path (`~/.cc-switch/cc-switch.db`). */
export function resolveCcSwitchDbPath(options?: {
  readonly dbPath?: string;
  readonly homeDir?: string;
}): string {
  const explicit = options?.dbPath?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const home = options?.homeDir?.trim() || os.homedir();
  return path.join(home, ".cc-switch", "cc-switch.db");
}

function queryReadOnlySqlite(
  dbPath: string,
  sql: string,
): readonly Record<string, unknown>[] {
  const req = createRequire(import.meta.url);
  if ("Bun" in globalThis) {
    const bunSqlite = req("bun:sqlite") as {
      Database: new (
        filename: string,
        opts?: { readonly?: boolean },
      ) => {
        query(q: string): { all(): Record<string, unknown>[] };
        close(): void;
      };
    };
    const db = new bunSqlite.Database(dbPath, { readonly: true });
    try {
      return db.query(sql).all();
    } finally {
      db.close();
    }
  }
  const nodeSqlite = req("node:sqlite") as {
    DatabaseSync: new (
      filename: string,
      opts?: { readOnly?: boolean },
    ) => {
      prepare(q: string): { all(): Record<string, unknown>[] };
      close(): void;
    };
  };
  const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function slugifyPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function appTypeLabel(appType: string): string {
  return APP_TYPE_DISPLAY_LABELS[appType] ?? appType;
}

function normalizeBaseUrlForApi(rawUrl: string, api: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (api === "anthropic-messages") {
    return trimmed.replace(/\/v1\/*$/, "");
  }
  if (api === "openai-responses" || api === "openai-completions") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname === "/" || parsed.pathname === "") {
        return `${trimmed}/v1`;
      }
    } catch {
      // Preserve non-URL inputs as-is.
    }
  }
  return trimmed;
}

function mapWireApi(rawWireApi: string | undefined): string {
  const normalized = rawWireApi?.trim().toLowerCase();
  if (normalized === "anthropic" || normalized === "anthropic-messages") {
    return "anthropic-messages";
  }
  if (normalized === "chat" || normalized === "completions" || normalized === "openai-completions") {
    return "openai-completions";
  }
  if (normalized === "gemini" || normalized === "google-generative-ai") {
    return "google-generative-ai";
  }
  return "openai-responses";
}

function parseSimpleTomlSections(
  toml: string,
): ReadonlyMap<string, Readonly<Record<string, string>>> {
  const sections = new Map<string, Record<string, string>>();
  let current = "";
  sections.set(current, {});

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (line.startsWith("[") && !line.startsWith("[[")) {
      const closeIdx = line.indexOf("]");
      if (closeIdx > 1) {
        current = line.slice(1, closeIdx).trim();
        if (!sections.has(current)) {
          sections.set(current, {});
        }
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    // Strip inline comment outside quotes when value is quoted.
    if (
      (val.startsWith('"') && val.lastIndexOf('"') > 0) ||
      (val.startsWith("'") && val.lastIndexOf("'") > 0)
    ) {
      const quote = val[0]!;
      const endQuote = val.indexOf(quote, 1);
      val = endQuote > 0 ? val.slice(1, endQuote) : val;
    } else {
      const hashIdx = val.indexOf("#");
      if (hashIdx >= 0) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    const target = sections.get(current) ?? {};
    target[key] = val;
    sections.set(current, target);
  }
  return sections;
}

function dedupeModels(models: readonly ModelInfo[]): readonly ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const m of models) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

function extractCandidateFromRow(
  row: RawCcSwitchProviderRow,
): Omit<ParsedCcSwitchCandidate, "suggestedId"> | null {
  let cfg: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.settings_config);
    if (isRecord(parsed)) {
      cfg = parsed;
    }
  } catch {
    return null;
  }

  const appType = row.app_type.trim().toLowerCase();
  const env = isRecord(cfg.env) ? cfg.env : undefined;
  const auth = isRecord(cfg.auth) ? cfg.auth : undefined;
  const tomlRaw = typeof cfg.config === "string" ? cfg.config : "";
  const category = asNonEmptyString(row.category);

  let api = "openai-completions";
  let rawBaseUrl: string | undefined;
  let apiKey: string | undefined;
  const models: ModelInfo[] = [];

  if (appType === "claude" || appType === "claude-desktop") {
    api = "anthropic-messages";
    rawBaseUrl =
      asNonEmptyString(env?.ANTHROPIC_BASE_URL) ??
      asNonEmptyString(cfg.baseUrl) ??
      asNonEmptyString(cfg.base_url);
    apiKey =
      asNonEmptyString(env?.ANTHROPIC_AUTH_TOKEN) ??
      asNonEmptyString(env?.ANTHROPIC_API_KEY) ??
      asNonEmptyString(cfg.apiKey);
    if (!rawBaseUrl && category !== "official" && apiKey) {
      rawBaseUrl = "https://api.anthropic.com";
    }
    for (const modelKey of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
    ]) {
      const m = asNonEmptyString(env?.[modelKey]);
      if (m) {
        models.push({ id: m, name: m, api });
      }
    }
    const topModel = asNonEmptyString(cfg.model);
    if (
      topModel &&
      !/^(?:default|opus|sonnet|haiku)$/i.test(topModel)
    ) {
      models.push({ id: topModel, name: topModel, api });
    }
  } else if (appType === "codex") {
    const sections = parseSimpleTomlSections(tomlRaw);
    const root = sections.get("") ?? {};
    const activeProvider = asNonEmptyString(root.model_provider);
    const providerSec =
      (activeProvider
        ? sections.get(`model_providers.${activeProvider}`)
        : undefined) ??
      [...sections.entries()].find(([k]) => k.startsWith("model_providers."))?.[1];

    api = mapWireApi(providerSec?.wire_api ?? root.wire_api);
    rawBaseUrl =
      asNonEmptyString(providerSec?.base_url) ??
      asNonEmptyString(root.base_url) ??
      asNonEmptyString(cfg.base_url) ??
      asNonEmptyString(cfg.baseUrl);
    apiKey =
      asNonEmptyString(auth?.OPENAI_API_KEY) ??
      asNonEmptyString(providerSec?.experimental_bearer_token) ??
      asNonEmptyString(root.experimental_bearer_token) ??
      asNonEmptyString(cfg.apiKey);
    const defaultModel = asNonEmptyString(root.model);
    if (defaultModel) {
      models.push({ id: defaultModel, name: defaultModel, api });
    }
  } else if (appType === "grokbuild") {
    const sections = parseSimpleTomlSections(tomlRaw);
    const modelsSec = sections.get("models") ?? {};
    const defaultModelId = asNonEmptyString(modelsSec.default);
    const modelSections = [...sections.entries()].filter(([k]) =>
      k.startsWith("model."),
    );
    const preferredSec =
      (defaultModelId
        ? sections.get(`model."${defaultModelId}"`) ??
          sections.get(`model.${defaultModelId}`)
        : undefined) ?? modelSections[0]?.[1];

    api = mapWireApi(preferredSec?.api_backend);
    rawBaseUrl =
      asNonEmptyString(preferredSec?.base_url) ??
      asNonEmptyString(cfg.base_url) ??
      asNonEmptyString(cfg.baseUrl);
    apiKey =
      asNonEmptyString(preferredSec?.api_key) ??
      asNonEmptyString(cfg.apiKey);

    for (const [, sec] of modelSections) {
      const mId = asNonEmptyString(sec.model);
      if (!mId) continue;
      const ctxWin = Number(sec.context_window);
      models.push({
        id: mId,
        name: mId,
        api: mapWireApi(sec.api_backend),
        ...(Number.isFinite(ctxWin) && ctxWin > 0 ? { contextWindow: ctxWin } : {}),
      });
    }
  } else if (appType === "gemini") {
    api = "google-generative-ai";
    rawBaseUrl =
      asNonEmptyString(env?.GOOGLE_GEMINI_BASE_URL) ??
      asNonEmptyString(env?.GEMINI_BASE_URL) ??
      asNonEmptyString(cfg.baseUrl);
    apiKey =
      asNonEmptyString(env?.GEMINI_API_KEY) ??
      asNonEmptyString(cfg.apiKey);
    if (!rawBaseUrl && apiKey) {
      rawBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
    }
  } else {
    api = asNonEmptyString(cfg.api) ?? "openai-completions";
    rawBaseUrl =
      asNonEmptyString(cfg.baseUrl) ??
      asNonEmptyString(cfg.base_url) ??
      asNonEmptyString(env?.OPENAI_BASE_URL);
    apiKey =
      asNonEmptyString(cfg.apiKey) ??
      asNonEmptyString(auth?.OPENAI_API_KEY) ??
      asNonEmptyString(env?.OPENAI_API_KEY);
  }

  // Skip built-in official placeholders that have neither a custom endpoint nor an API key.
  if (!rawBaseUrl && !apiKey) {
    return null;
  }
  if (!rawBaseUrl) {
    return null;
  }

  const baseUrl = normalizeBaseUrlForApi(rawBaseUrl, api);
  if (!baseUrl) {
    return null;
  }

  const key = `${appType}:${row.id}`;
  const labelSuffix = appTypeLabel(appType);
  const suggestedLabel = row.name.toLowerCase().includes(labelSuffix.toLowerCase())
    ? row.name
    : `${row.name} (${labelSuffix})`;

  return {
    key,
    ccSwitchId: row.id,
    appType,
    name: row.name,
    suggestedLabel,
    api,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    isCurrent: row.is_current === 1,
    ...(category ? { category } : {}),
    models: dedupeModels(models),
  };
}

function readCandidatesFromDb(dbPath: string): readonly ParsedCcSwitchCandidate[] {
  const rows = queryReadOnlySqlite(
    dbPath,
    "SELECT id, app_type, name, category, is_current, settings_config FROM providers ORDER BY is_current DESC, sort_index ASC, created_at ASC",
  ) as unknown as RawCcSwitchProviderRow[];

  const usedIds = new Set<string>();
  const out: ParsedCcSwitchCandidate[] = [];

  for (const row of rows) {
    const partial = extractCandidateFromRow(row);
    if (!partial) continue;

    const appSlug = slugifyPart(partial.appType) || "app";
    const nameSlug = slugifyPart(partial.name) || slugifyPart(partial.ccSwitchId) || "provider";
    const baseId = `ccswitch-${appSlug}-${nameSlug}`;
    let candidateId = baseId;
    let suffix = 2;
    while (usedIds.has(candidateId)) {
      candidateId = `${baseId}-${suffix++}`;
    }
    usedIds.add(candidateId);
    out.push({
      ...partial,
      suggestedId: candidateId,
    });
  }
  return out;
}

function toPublicProvider(
  candidate: ParsedCcSwitchCandidate,
  existingIds?: ReadonlySet<string>,
): CcSwitchDiscoveredProvider {
  return {
    key: candidate.key,
    ccSwitchId: candidate.ccSwitchId,
    appType: candidate.appType,
    name: candidate.name,
    suggestedId: candidate.suggestedId,
    suggestedLabel: candidate.suggestedLabel,
    api: candidate.api,
    baseUrl: candidate.baseUrl,
    hasApiKey: Boolean(candidate.apiKey),
    isCurrent: candidate.isCurrent,
    ...(candidate.category ? { category: candidate.category } : {}),
    models: candidate.models,
    ...(existingIds
      ? { alreadyImported: existingIds.has(candidate.suggestedId) }
      : {}),
  };
}

/**
 * Discovers importable model providers configured in the local CC Switch SQLite database.
 * Secret tokens/API keys are never returned by discovery; they are only persisted when importing.
 */
export function discoverCcSwitchProviders(options?: {
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly existingProviderIds?: ReadonlySet<string>;
}): CcSwitchDiscoverResult {
  const dbPath = resolveCcSwitchDbPath(options);
  if (!fs.existsSync(dbPath)) {
    return { found: false, dbPath, providers: [] };
  }
  const candidates = readCandidatesFromDb(dbPath);
  return {
    found: true,
    dbPath,
    providers: candidates.map((c) =>
      toPublicProvider(c, options?.existingProviderIds),
    ),
  };
}

/**
 * Imports discovered CC Switch model providers into Mira's `ModelService`.
 */
export async function importCcSwitchProviders(
  modelService: CcSwitchModelServiceLike,
  options: CcSwitchImportOptions = {},
): Promise<CcSwitchImportResult> {
  const dbPath = resolveCcSwitchDbPath(options);
  if (!fs.existsSync(dbPath)) {
    return {
      found: false,
      dbPath,
      imported: [],
      updated: [],
      skipped: [],
      errors: [],
    };
  }

  const allCandidates = readCandidatesFromDb(dbPath);
  const filterSet =
    options.ids && options.ids.length > 0
      ? new Set(options.ids.map((id) => id.trim()).filter(Boolean))
      : undefined;

  const selected = allCandidates.filter((c) => {
    if (options.currentOnly && !c.isCurrent) {
      return false;
    }
    if (filterSet && !filterSet.has(c.key) && !filterSet.has(c.suggestedId)) {
      return false;
    }
    return true;
  });

  const existingViews = await modelService.listProviders();
  const existingById = new Map(existingViews.map((v) => [v.id, v]));

  const imported: CcSwitchImportEntryResult[] = [];
  const updated: CcSwitchImportEntryResult[] = [];
  const skipped: CcSwitchImportEntryResult[] = [];
  const errors: CcSwitchImportError[] = [];

  for (const candidate of selected) {
    const entryMeta: CcSwitchImportEntryResult = {
      key: candidate.key,
      id: candidate.suggestedId,
      label: candidate.suggestedLabel,
      appType: candidate.appType,
      api: candidate.api,
      baseUrl: candidate.baseUrl,
    };
    const existing = existingById.get(candidate.suggestedId);
    if (existing) {
      if (!options.overwrite || existing.readOnly) {
        skipped.push(entryMeta);
        continue;
      }
      try {
        await modelService.updateManualProvider({
          id: candidate.suggestedId,
          label: candidate.suggestedLabel,
          api: candidate.api,
          baseUrl: candidate.baseUrl,
          ...(candidate.apiKey ? { apiKey: candidate.apiKey } : {}),
          ...(candidate.models.length > 0 ? { models: candidate.models } : {}),
        });
        updated.push(entryMeta);
      } catch (err) {
        errors.push({
          key: candidate.key,
          id: candidate.suggestedId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    try {
      await modelService.addManualProvider({
        id: candidate.suggestedId,
        label: candidate.suggestedLabel,
        api: candidate.api,
        baseUrl: candidate.baseUrl,
        ...(candidate.apiKey ? { apiKey: candidate.apiKey } : {}),
        ...(candidate.models.length > 0 ? { models: candidate.models } : {}),
      });
      existingById.set(candidate.suggestedId, {
        id: candidate.suggestedId,
        readOnly: false,
      });
      imported.push(entryMeta);
    } catch (err) {
      errors.push({
        key: candidate.key,
        id: candidate.suggestedId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    found: true,
    dbPath,
    imported,
    updated,
    skipped,
    errors,
  };
}

export interface CcSwitchProviderSyncPatch {
  readonly id: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly models?: readonly ModelInfo[];
  readonly changed: boolean;
}

const CLAUDE_MODEL_ID_RE =
  /\bclaude-(opus|sonnet|haiku|fable|mythos)-([4-9])(?:-(\d+))?(?:-(\d{8}))?\b/g;

interface CachedCliModels {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly models: readonly ModelInfo[];
}

let claudeCliModelCache: CachedCliModels | undefined;

function compareVersionTuples(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

/**
 * Extracts the latest model ID per Claude family (opus, sonnet, haiku, fable, mythos)
 * from a Claude Code CLI binary or JS bundle.
 */
export function extractLatestClaudeCliModelsFromBuffer(
  buf: Buffer,
  api = "anthropic-messages",
): readonly ModelInfo[] {
  const txt = buf.toString("latin1");
  const bestByFamily = new Map<
    string,
    { readonly id: string; readonly ver: readonly [number, number, number] }
  >();

  for (const match of txt.matchAll(CLAUDE_MODEL_ID_RE)) {
    const id = match[0];
    const family = match[1]!;
    const major = Number(match[2] ?? 0);
    const minor = Number(match[3] ?? 0);
    const dateStamp = Number(match[4] ?? 0);
    const ver: readonly [number, number, number] = [major, minor, dateStamp];
    const prev = bestByFamily.get(family);
    if (!prev || compareVersionTuples(ver, prev.ver) > 0) {
      bestByFamily.set(family, { id, ver });
    } else if (
      compareVersionTuples(ver, prev.ver) === 0 &&
      id.length < prev.id.length
    ) {
      // Prefer canonical un-dated alias when major/minor/date tie.
      bestByFamily.set(family, { id, ver });
    }
  }

  return [...bestByFamily.values()]
    .map((entry) => ({ id: entry.id, name: entry.id, api }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function resolveClaudeCliBinaryPath(explicitPath?: string): string | undefined {
  if (explicitPath?.trim()) {
    const resolved = path.resolve(explicitPath.trim());
    return fs.existsSync(resolved) ? resolved : undefined;
  }

  const candidates: string[] = [];
  const pathEnv = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";

  for (const rawDir of pathEnv.split(sep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    if (process.platform === "win32") {
      candidates.push(
        path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
        path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
        path.join(dir, "claude.exe"),
      );
    } else {
      candidates.push(path.join(dir, "claude"));
    }
  }

  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    const programFiles = process.env.ProgramFiles;
    const home = os.homedir();
    if (programFiles) {
      candidates.push(
        path.join(programFiles, "nodejs", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
        path.join(programFiles, "nodejs", "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
      );
    }
    if (appData) {
      candidates.push(
        path.join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
        path.join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
      );
    }
    candidates.push(path.join(home, ".local", "bin", "claude.exe"));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (!fs.existsSync(candidate)) continue;
      const real = fs.realpathSync(candidate);
      const stat = fs.statSync(real);
      if (stat.isFile() && stat.size > 1024) {
        return real;
      }
    } catch {
      // Ignore inaccessible candidates.
    }
  }
  return undefined;
}

/**
 * Discovers latest Claude model IDs embedded in the locally installed Claude Code CLI,
 * cached by binary path + mtime + size so repeated refreshes are instantaneous.
 */
export function discoverClaudeCliModels(options?: {
  readonly binaryPath?: string;
  readonly api?: string;
}): readonly ModelInfo[] {
  const api = options?.api ?? "anthropic-messages";
  const binPath = resolveClaudeCliBinaryPath(options?.binaryPath);
  if (!binPath) {
    return [];
  }
  try {
    const stat = fs.statSync(binPath);
    if (
      claudeCliModelCache &&
      claudeCliModelCache.path === binPath &&
      claudeCliModelCache.mtimeMs === stat.mtimeMs &&
      claudeCliModelCache.size === stat.size
    ) {
      return claudeCliModelCache.models;
    }
    const buf = fs.readFileSync(binPath);
    const models = extractLatestClaudeCliModelsFromBuffer(buf, api);
    claudeCliModelCache = {
      path: binPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      models,
    };
    return models;
  } catch {
    return [];
  }
}

/**
 * Reads explicit Claude model IDs from `~/.claude/settings.json` (`modelSettings` keys,
 * `env.ANTHROPIC_*MODEL*`, and non-alias top-level `model`).
 */
export function discoverClaudeSettingsModels(options?: {
  readonly homeDir?: string;
  readonly api?: string;
}): readonly ModelInfo[] {
  const api = options?.api ?? "anthropic-messages";
  const home = options?.homeDir?.trim() || os.homedir();
  const settingsPath = path.join(home, ".claude", "settings.json");
  if (!fs.existsSync(settingsPath)) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    if (!isRecord(parsed)) return [];
    const models: ModelInfo[] = [];

    if (isRecord(parsed.modelSettings)) {
      for (const key of Object.keys(parsed.modelSettings)) {
        const trimmed = key.trim();
        if (trimmed && !/^(?:default|opus|sonnet|haiku|fable)$/i.test(trimmed)) {
          models.push({ id: trimmed, name: trimmed, api });
        }
      }
    }

    if (isRecord(parsed.env)) {
      for (const envKey of [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
      ]) {
        const m = asNonEmptyString(parsed.env[envKey]);
        if (m) {
          models.push({ id: m, name: m, api });
        }
      }
    }

    const topModel = asNonEmptyString(parsed.model);
    if (topModel && !/^(?:default|opus|sonnet|haiku|fable)$/i.test(topModel)) {
      models.push({ id: topModel, name: topModel, api });
    }

    return dedupeModels(models);
  } catch {
    return [];
  }
}

/**
 * Computes an incremental sync patch from the local CC Switch SQLite database for an
 * already-imported `ccswitch-*` provider. Merges newly configured CC Switch models
 * (and, for Claude providers, latest models discovered from local Claude Code CLI &
 * `~/.claude/settings.json`) with existing manual models without discarding user-added entries.
 */
export function computeCcSwitchProviderSyncPatch(input: {
  readonly providerId: string;
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly claudeCliPath?: string;
  readonly currentLabel?: string;
  readonly currentApi?: string;
  readonly currentBaseUrl?: string;
  readonly currentApiKey?: string;
  readonly currentModels?: readonly ModelInfo[];
}): CcSwitchProviderSyncPatch | null {
  if (!input.providerId.startsWith("ccswitch-")) {
    return null;
  }
  const dbPath = resolveCcSwitchDbPath({
    dbPath: input.dbPath,
    homeDir: input.homeDir,
  });
  if (!fs.existsSync(dbPath)) {
    return null;
  }

  let candidates: readonly ParsedCcSwitchCandidate[];
  try {
    candidates = readCandidatesFromDb(dbPath);
  } catch {
    return null;
  }

  const candidate = candidates.find((c) => c.suggestedId === input.providerId);
  if (!candidate) {
    return null;
  }

  const isClaudeProvider =
    candidate.appType === "claude" || candidate.appType === "claude-desktop";
  const claudeSettingsModels = isClaudeProvider
    ? discoverClaudeSettingsModels({
        homeDir: input.homeDir,
        api: candidate.api,
      })
    : [];
  const claudeCliModels = isClaudeProvider
    ? discoverClaudeCliModels({
        binaryPath: input.claudeCliPath,
        api: candidate.api,
      })
    : [];

  const existingModels = input.currentModels ?? [];
  const mergedModels = dedupeModels([
    ...existingModels,
    ...candidate.models,
    ...claudeSettingsModels,
    ...claudeCliModels,
  ]);
  const existingModelIds = new Set(existingModels.map((m) => m.id));
  const modelsChanged =
    mergedModels.length !== existingModels.length ||
    mergedModels.some((m) => !existingModelIds.has(m.id));
  const labelChanged =
    (input.currentLabel ?? input.providerId) !== candidate.suggestedLabel;
  const apiChanged = input.currentApi !== candidate.api;
  const baseUrlChanged = input.currentBaseUrl !== candidate.baseUrl;
  const apiKeyChanged =
    Boolean(candidate.apiKey) && candidate.apiKey !== input.currentApiKey;

  const changed =
    labelChanged || apiChanged || baseUrlChanged || apiKeyChanged || modelsChanged;

  return {
    id: candidate.suggestedId,
    label: candidate.suggestedLabel,
    api: candidate.api,
    baseUrl: candidate.baseUrl,
    ...(apiKeyChanged && candidate.apiKey ? { apiKey: candidate.apiKey } : {}),
    ...(mergedModels.length > 0 ? { models: mergedModels } : {}),
    changed,
  };
}
