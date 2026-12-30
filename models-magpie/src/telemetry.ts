import en from "../locales/en.json";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ModelUsageAccountSummary,
  ModelUsageReport,
  ModelUsageResetCreditItem,
  ModelUsageResetCredits,
  ModelUsageWindow,
} from "@mira/model-api";

export const SLOW_TTFT_MS = 8_000;

export interface MagpieRouteTry {
  readonly id?: string;
  readonly model?: string;
  readonly status?: number;
  readonly fail?: string | null;
  readonly served?: string;
}

export interface MagpieRouteRecord {
  readonly time?: string;
  readonly session?: string;
  readonly responseId?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly served?: string;
  readonly status?: number;
  readonly ttft?: number | null;
  readonly affinity?: { readonly kept?: boolean } | null;
  readonly tries?: readonly MagpieRouteTry[];
}

export interface MagpieRouteAlert {
  readonly key: string;
  readonly text: string;
}

export interface MagpieQuotaWindow {
  readonly name?: string;
  readonly used?: number;
  readonly remaining?: number;
  readonly resetsAt?: string;
  readonly resetSecs?: number;
  readonly pool?: string;
  readonly family?: string;
  readonly display?: string;
  readonly amount?: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly aside?: boolean;
  readonly text?: boolean;
}

export interface MagpieQuotaResetEach {
  readonly id?: string;
  readonly until?: string;
}

export interface MagpieQuotaReset {
  readonly count?: number;
  readonly until?: string;
  readonly each?: readonly MagpieQuotaResetEach[];
}

export interface MagpieQuotaEntry {
  readonly provider?: string;
  readonly name?: string;
  readonly kind?: string;
  readonly pin?: string;
  readonly plan?: string;
  readonly user?: string;
  readonly balance?: string;
  readonly resets?: MagpieQuotaReset;
  readonly windows?: readonly MagpieQuotaWindow[];
  readonly readAt?: string;
  readonly last?: boolean;
  readonly lastServedAt?: string;
}


export function defaultMagpieConfigDir(): string {
  return path.join(os.homedir(), ".config", "magpie");
}

/**
 * Extracts the upstream provider prefix used for quota lookup (e.g.
 * `cursor/composer-2.5` -> `cursor`). Excludes routing prefixes (`group`,
 * `auto`, `magpie`) so an unresolved group never pulls an unrelated account.
 */
export function quotaKeyFromModel(model: unknown): string | undefined {
  if (typeof model !== "string") return undefined;
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return undefined;
  const key = trimmed.slice(0, slash);
  if (!key || key === "group" || key === "auto" || key === "magpie") {
    return undefined;
  }
  return key;
}

/**
 * Aligns catalog model IDs (`auto/<model>`) with routing log IDs
 * (`group/auto-<model>`).
 */
export function routeModelMatches(
  routeModel: string | undefined,
  currentModelId: string | undefined,
): boolean {
  if (!routeModel || !currentModelId) return false;
  if (routeModel === currentModelId) return true;
  if (
    currentModelId.startsWith("auto/") &&
    routeModel === `group/auto-${currentModelId.slice(5)}`
  ) {
    return true;
  }
  if (
    routeModel.startsWith("auto/") &&
    currentModelId === `group/auto-${routeModel.slice(5)}`
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves the concrete `provider/model` that answered a routed request from a
 * gateway routing log record.
 */
export function extractServedModelFromRoute(
  route: MagpieRouteRecord,
): string | undefined {
  const combine = (provider?: string, model?: string): string | undefined => {
    const m = model?.trim();
    if (!m) return undefined;
    if (m.includes("/")) {
      return m.startsWith("magpie/") || m.startsWith("group/") || m.startsWith("auto/")
        ? undefined
        : m;
    }
    const p = provider?.trim();
    if (!p || p === "group" || p === "auto" || p === "magpie") return undefined;
    return `${p}/${m}`;
  };

  const direct = combine(route.provider, route.served);
  if (direct) return direct;

  const tries = route.tries ?? [];
  for (let i = tries.length - 1; i >= 0; i--) {
    const t = tries[i];
    if (t?.status !== 200) continue;
    const fromTry = combine(t.id, t.served ?? t.model);
    if (fromTry) return fromTry;
  }
  return undefined;
}

/**
 * Formats a concrete upstream `provider/model` (e.g. `cursor/composer-2.5` or
 * `anthropic/claude-sonnet-5-5`) into a compact status-line label while keeping
 * the full upstream attribution in the status tooltip.
 */
export function formatServedModelShort(servedId: string): string {
  const trimmed = servedId.trim();
  if (!trimmed) return "";
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 && slash < trimmed.length - 1
    ? trimmed.slice(slash + 1)
    : trimmed;
}

type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string;

const defaultTelemetryT: Translate = (key, params) => {
  const template = (en.messages as Readonly<Record<string, string>>)[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};

/**
 * Extracts actionable routing alerts (provider failover / failure, or account
 * switch invalidating prompt cache). Ignores client-cancelled 499 requests.
 */
export function extractRouteAlerts(
  route: MagpieRouteRecord,
  t: Translate = defaultTelemetryT,
): readonly MagpieRouteAlert[] {
  if (route.status === 499) return [];
  const alerts: MagpieRouteAlert[] = [];
  const tries = route.tries ?? [];
  const failed = tries.filter((tItem) => tItem.status !== 200 && tItem.status !== 499);
  if (failed.length > 0) {
    const reasons = [
      ...new Set(
        failed.map(
          (tItem) =>
            `${tItem.id ?? "upstream"} ${tItem.fail === "refused" ? t("alert.refused") : String(tItem.status ?? "?")}`,
        ),
      ),
    ];
    let served: string | undefined;
    if (route.status === 200) {
      for (let i = tries.length - 1; i >= 0; i--) {
        if (tries[i]?.status === 200 && tries[i]?.id) {
          served = tries[i]!.id;
          break;
        }
      }
    }
    const reasonText = reasons.join(", ");
    alerts.push({
      key: `fail:${reasons.join(",")}`,
      text: served
        ? t("alert.failover", { reasons: reasonText, served })
        : t("alert.upstreamFailed", { reasons: reasonText }),
    });
  }
  if (route.affinity?.kept === false) {
    alerts.push({
      key: "cache",
      text: t("alert.cacheInvalidated"),
    });
  }
  return alerts;
}

function readTailUtf8(filePath: string, maxBytes = 400_000): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const length = Math.min(stat.size, maxBytes);
    const start = Math.max(0, stat.size - length);
    const buf = Buffer.allocUnsafe(length);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Reads the latest matching routing trace from Magpie's internal daily log
 * (`<configDir>/routing/<YYYY-MM-DD>.jsonl`).
 *
 * Internal file dependency (kept intentionally): Magpie currently exposes no
 * public CLI or gateway HTTP API for per-request routing telemetry (`served`,
 * `ttft`, `tries`, `affinity.kept`, or `session`/`responseId` correlation).
 * Replace with the official API once Magpie provides one.
 */
export function readLastMagpieRoute(
  configDir: string,
  opts: {
    readonly sessionId?: string;
    readonly responseId?: string;
    readonly modelId?: string;
    readonly now?: Date;
    readonly maxAgeMs?: number;
  },
): MagpieRouteRecord | undefined {
  const now = opts.now ?? new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const filePath = path.join(configDir, "routing", `${day}.jsonl`);
  const tail = readTailUtf8(filePath);
  if (!tail) return undefined;

  const lines = tail.split("\n");
  const nowMs = now.getTime();
  const maxAgeMs = opts.maxAgeMs ?? 20_000;

  let fallbackByModel: MagpieRouteRecord | undefined;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.startsWith("{")) continue;

    // Fast substring pre-filter when searching by responseId or sessionId.
    const matchesRespHint =
      Boolean(opts.responseId) && line.includes(opts.responseId!);
    const matchesSessHint =
      Boolean(opts.sessionId) && line.includes(opts.sessionId!);
    if (
      !matchesRespHint &&
      !matchesSessHint &&
      fallbackByModel !== undefined
    ) {
      continue;
    }

    let parsed: MagpieRouteRecord;
    try {
      parsed = JSON.parse(line) as MagpieRouteRecord;
    } catch {
      continue;
    }

    if (opts.responseId && parsed.responseId === opts.responseId) {
      return parsed;
    }
    if (opts.sessionId && parsed.session === opts.sessionId) {
      if (!opts.modelId || routeModelMatches(parsed.model, opts.modelId)) {
        return parsed;
      }
    }
    if (
      !fallbackByModel &&
      opts.modelId &&
      routeModelMatches(parsed.model, opts.modelId)
    ) {
      const ts = parsed.time ? Date.parse(parsed.time) : Number.NaN;
      if (Number.isFinite(ts) && Math.abs(nowMs - ts) <= maxAgeMs) {
        fallbackByModel = parsed;
      }
    }
  }

  return fallbackByModel;
}

function stripPoolPrefix(name: string, pool?: string): string {
  const trimmed = name.trim();
  const dotIdx = trimmed.indexOf("·");
  if (dotIdx > 0) {
    const tail = trimmed.slice(dotIdx + 1).trim();
    if (tail) return tail;
  }
  if (pool?.trim()) {
    const prefix = `${pool.trim()} `;
    if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
      const tail = trimmed.slice(prefix.length).replace(/^[-–—·:]\s*/, "").trim();
      if (tail) return tail;
    }
  }
  return trimmed;
}

function windowIdOf(w: MagpieQuotaWindow): "5h" | "7d" | "1d" | "mo" | undefined {
  const rawName = (w.name ?? "").trim();
  const name = stripPoolPrefix(rawName, w.pool).toLowerCase();
  if (name === "5h" || name === "5 hours" || name === "5 hour") return "5h";
  if (name === "7d" || name === "7 days" || name === "7 day") return "7d";
  if (name === "1d" || name === "1 day" || name === "24h" || name === "daily") {
    return "1d";
  }
  if (
    name === "30d" ||
    name === "30 days" ||
    name === "30 day" ||
    name === "month" ||
    name === "monthly" ||
    name === "monthly vibe"
  ) {
    return "mo";
  }
  if (rawName) return undefined;
  const secs = w.resetSecs;
  if (typeof secs !== "number") return undefined;
  if (Math.abs(secs - 30 * 86_400) < 3 * 86_400) return "mo";
  if (Math.abs(secs - 7 * 86_400) < 3_600) return "7d";
  if (Math.abs(secs - 86_400) < 600) return "1d";
  if (Math.abs(secs - 5 * 3_600) < 600) return "5h";
  return undefined;
}

const WINDOW_ORDER_RANK: Readonly<Record<string, number>> = {
  "5h": 0,
  "1d": 1,
  "7d": 2,
  mo: 3,
};

function preferredPoolMatches(pool: string | undefined, modelId: string | undefined): boolean {
  if (!pool || !modelId) return false;
  const p = pool.trim().toLowerCase();
  const m = modelId.trim().toLowerCase();
  if (/gemini/i.test(m)) {
    return p.includes("gemini");
  }
  if (/claude|gpt|o1|o3|o4|codex/i.test(m)) {
    return p.includes("claude") || p.includes("gpt");
  }
  return false;
}

function parseWindowResetsAt(w: MagpieQuotaWindow, fetchedAt: number): number | undefined {
  if (w.resetsAt) {
    const parsed = Date.parse(w.resetsAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof w.resetSecs === "number" && Number.isFinite(w.resetSecs) && w.resetSecs > 0) {
    return fetchedAt + Math.round(w.resetSecs * 1000);
  }
  return undefined;
}

function parseResetCredits(resets: MagpieQuotaReset | undefined): ModelUsageResetCredits | undefined {
  if (!resets) return undefined;
  const count = Math.max(0, Math.trunc(resets.count ?? 0));
  if (count <= 0) return undefined;

  const credits: ModelUsageResetCreditItem[] = [];
  if (Array.isArray(resets.each) && resets.each.length > 0) {
    for (const item of resets.each) {
      const expiresAt = item.until ? Date.parse(item.until) : Number.NaN;
      credits.push({
        ...(item.id ? { id: item.id } : {}),
        remainingCount: 1,
        ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
        usable: true,
        status: "available",
      });
    }
  } else if (resets.until) {
    const expiresAt = Date.parse(resets.until);
    if (Number.isFinite(expiresAt)) {
      credits.push({
        remainingCount: count,
        expiresAt,
        usable: true,
        status: "available",
      });
    }
  }

  return {
    availableCount: count,
    redeemableCount: count,
    ...(credits.length > 0 ? { credits } : {}),
  };
}

function formatQuotaAmount(value: number): string {
  if (Number.isInteger(value)) {
    return value.toLocaleString("en-US");
  }
  return Number(value.toFixed(2)).toLocaleString("en-US", {
    maximumFractionDigits: 2,
  });
}

function formatWindowDisplay(w: MagpieQuotaWindow): string | undefined {
  const explicit = w.display?.trim();
  if (explicit) return explicit;
  if (
    typeof w.amount !== "number" ||
    !Number.isFinite(w.amount) ||
    typeof w.limit !== "number" ||
    !Number.isFinite(w.limit) ||
    w.limit <= 0
  ) {
    return undefined;
  }
  const unit = w.unit?.trim();
  if (unit && unit.toUpperCase() === "USD") {
    return `$${w.amount.toFixed(2)} / $${w.limit.toFixed(2)}`;
  }
  const base = `${formatQuotaAmount(w.amount)} / ${formatQuotaAmount(w.limit)}`;
  return unit ? `${base} ${unit}` : base;
}

function mergeQuotaResets(
  a: MagpieQuotaReset | undefined,
  b: MagpieQuotaReset | undefined,
): MagpieQuotaReset | undefined {
  if (!a) return b;
  if (!b) return a;
  const countA = Math.max(0, Math.trunc(a.count ?? 0));
  const countB = Math.max(0, Math.trunc(b.count ?? 0));
  if (countB > countA) return b;
  if (countA > countB) return a;
  return (a.each?.length ?? 0) >= (b.each?.length ?? 0) ? a : b;
}

function newerIsoTimestamp(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  const aTrim = a?.trim();
  const bTrim = b?.trim();
  if (!aTrim) return bTrim || undefined;
  if (!bTrim) return aTrim;
  const aMs = Date.parse(aTrim);
  const bMs = Date.parse(bTrim);
  if (!Number.isFinite(aMs)) return bTrim;
  if (!Number.isFinite(bMs)) return aTrim;
  return bMs > aMs ? bTrim : aTrim;
}

function mergeQuotaEntry(
  base: MagpieQuotaEntry,
  incoming: MagpieQuotaEntry,
): MagpieQuotaEntry {
  const baseWindows = base.windows ?? [];
  const incomingWindows = incoming.windows ?? [];
  const mergedWindows =
    incomingWindows.length === 0
      ? baseWindows
      : baseWindows.length === 0
        ? incomingWindows
        : [...baseWindows, ...incomingWindows];
  const baseKind = base.kind?.trim();
  const incomingKind = incoming.kind?.trim();
  const kind =
    baseKind && baseKind.toLowerCase() !== "balance"
      ? baseKind
      : incomingKind || baseKind;
  const balance = base.balance?.trim() || incoming.balance?.trim();
  const plan = base.plan?.trim() || incoming.plan?.trim();
  const user = base.user?.trim() || incoming.user?.trim();
  const name = base.name?.trim() || incoming.name?.trim();
  const provider = base.provider?.trim() || incoming.provider?.trim();
  const pin = base.pin?.trim() || incoming.pin?.trim();
  const resets = mergeQuotaResets(base.resets, incoming.resets);
  const readAt = newerIsoTimestamp(base.readAt, incoming.readAt);
  const lastServedAt = newerIsoTimestamp(base.lastServedAt, incoming.lastServedAt);
  const last = Boolean(base.last || incoming.last);
  return {
    ...(provider ? { provider } : {}),
    ...(name ? { name } : {}),
    ...(kind ? { kind } : {}),
    ...(pin ? { pin } : {}),
    ...(plan ? { plan } : {}),
    ...(user ? { user } : {}),
    ...(balance ? { balance } : {}),
    ...(resets ? { resets } : {}),
    windows: mergedWindows,
    ...(readAt ? { readAt } : {}),
    ...(last ? { last: true } : {}),
    ...(lastServedAt ? { lastServedAt } : {}),
  };
}

/**
 * Magpie may emit multiple entries with different `kind` values (e.g. `plan`
 * and `balance`) for the same upstream account, sharing a single `pin`.
 * Merge entries sharing a non-empty `pin` into one logical account so a single
 * subscription is never split into duplicate peer accounts.
 */
function mergeQuotaEntriesByPin(
  entries: readonly MagpieQuotaEntry[],
): MagpieQuotaEntry[] {
  const merged: MagpieQuotaEntry[] = [];
  const byPin = new Map<string, number>();
  for (const entry of entries) {
    const pinKey = entry.pin?.trim().toLowerCase();
    if (!pinKey) {
      merged.push(entry);
      continue;
    }
    const existingIdx = byPin.get(pinKey);
    if (existingIdx === undefined) {
      byPin.set(pinKey, merged.length);
      merged.push(entry);
    } else {
      merged[existingIdx] = mergeQuotaEntry(merged[existingIdx]!, entry);
    }
  }
  return merged;
}

function parseEntryWindows(
  chosen: MagpieQuotaEntry,
  fetchedAt: number,
  modelId: string | undefined,
): ModelUsageWindow[] {
  const rawWindows = chosen.windows ?? [];
  // Prefer windows matching the active model's pool when a provider exposes
  // multiple pools (e.g. Gemini vs Claude & GPT) with overlapping window ids.
  const orderedWindows = modelId
    ? [
        ...rawWindows.filter((w) => preferredPoolMatches(w.pool, modelId)),
        ...rawWindows.filter((w) => !preferredPoolMatches(w.pool, modelId)),
      ]
    : rawWindows;

  const windows: ModelUsageWindow[] = [];
  const seen = new Set<string>();
  for (const w of orderedWindows) {
    if (w.text) continue;
    const id = windowIdOf(w);
    if (!id || typeof w.used !== "number" || !Number.isFinite(w.used)) {
      continue;
    }
    const dedupeKey = `${id}|${w.pool?.trim().toLowerCase() ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const used = Math.max(0, Math.min(100, w.used));
    const remaining =
      typeof w.remaining === "number" && Number.isFinite(w.remaining)
        ? Math.max(0, Math.min(100, w.remaining))
        : Math.max(0, Math.min(100, 100 - used));
    const resetsAt = parseWindowResetsAt(w, fetchedAt);
    const display = formatWindowDisplay(w);
    const cleanLabel = w.name
      ? w.pool?.trim()
        ? stripPoolPrefix(w.name, w.pool)
        : w.name.trim()
      : undefined;
    windows.push({
      id,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      ...(w.pool?.trim() ? { pool: w.pool.trim() } : {}),
      usedPercent: used,
      remainingPercent: remaining,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(display ? { display } : {}),
      ...(w.aside ? { aside: true } : {}),
      status: used >= 95 ? "exhausted" : used >= 80 ? "warning" : "ok",
    });
  }

  // Sort canonically (5h -> 1d -> 7d -> mo) while keeping preferred pool first.
  windows.sort((a, b) => {
    const pa = preferredPoolMatches(a.pool, modelId) ? 0 : 1;
    const pb = preferredPoolMatches(b.pool, modelId) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const ra = WINDOW_ORDER_RANK[a.id] ?? 10;
    const rb = WINDOW_ORDER_RANK[b.id] ?? 10;
    return ra - rb;
  });

  // Fallback for providers that expose named quota buckets without standard
  // 5h/1d/7d/30d names (e.g. Cursor Models / Other Models / Platform API credits).
  if (windows.length === 0) {
    const namedNumeric = orderedWindows.filter(
      (w) => !w.text && typeof w.used === "number" && Number.isFinite(w.used),
    );
    const primaryNamed = namedNumeric.filter((w) => !w.aside);
    const secondaryNamed = namedNumeric.filter((w) => w.aside);
    for (const w of [...primaryNamed, ...secondaryNamed]) {
      const label = w.name?.trim();
      if (!label) continue;
      const dedupeKey = `${label.toLowerCase()}|${w.pool?.trim().toLowerCase() ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const used = Math.max(0, Math.min(100, w.used!));
      const resetsAt = parseWindowResetsAt(w, fetchedAt);
      const display = formatWindowDisplay(w);
      windows.push({
        id: label,
        label,
        ...(w.pool?.trim() ? { pool: w.pool.trim() } : {}),
        usedPercent: used,
        remainingPercent: Math.max(0, Math.min(100, 100 - used)),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(display ? { display } : {}),
        ...(w.aside ? { aside: true } : {}),
        status: used >= 95 ? "exhausted" : used >= 80 ? "warning" : "ok",
      });
    }
  }

  return windows;
}

/**
 * Parses the JSON output from Magpie's official `magpie quota <provider> --json`
 * CLI command into a standard, provider-agnostic `ModelUsageReport`.
 */
export function parseMagpieQuotaCliOutput(
  stdout: string,
  providerKey: string,
  opts?: { readonly modelId?: string; readonly now?: number },
): ModelUsageReport | undefined {
  const normalizedKey = providerKey.trim();
  if (
    !normalizedKey ||
    normalizedKey === "group" ||
    normalizedKey === "auto" ||
    normalizedKey === "magpie"
  ) {
    return undefined;
  }

  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const startIdx = trimmed.indexOf("[");
  const endIdx = trimmed.lastIndexOf("]");
  if (startIdx < 0 || endIdx <= startIdx) return undefined;

  let entries: MagpieQuotaEntry[];
  try {
    const parsed = JSON.parse(trimmed.slice(startIdx, endIdx + 1)) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    entries = parsed.filter(
      (item): item is MagpieQuotaEntry =>
        typeof item === "object" && item !== null,
    );
  } catch {
    return undefined;
  }

  if (entries.length === 0) return undefined;

  const targetLower = normalizedKey.toLowerCase();
  const providerMatches = entries.filter(
    (e) => (e.provider ?? "").trim().toLowerCase() === targetLower,
  );
  const candidates = mergeQuotaEntriesByPin(
    providerMatches.length > 0 ? providerMatches : entries,
  );

  const scoreEntry = (e: MagpieQuotaEntry): number => {
    const lastServed = e.lastServedAt ? Date.parse(e.lastServedAt) : 0;
    const readAt = e.readAt ? Date.parse(e.readAt) : 0;
    return (e.last ? 1e15 : 0) + (Number.isFinite(lastServed) ? lastServed : 0) + (Number.isFinite(readAt) ? readAt * 1e-3 : 0);
  };
  const sorted = [...candidates].sort((a, b) => scoreEntry(b) - scoreEntry(a));

  const chosen =
    sorted.find((e) => (e.windows?.length ?? 0) > 0) ??
    sorted.find(
      (e) => Boolean(e.balance?.trim()) || (e.resets?.count ?? 0) > 0,
    ) ??
    sorted[0];
  if (!chosen) return undefined;

  const now = opts?.now ?? Date.now();
  const fetchedAt =
    chosen.readAt && Number.isFinite(Date.parse(chosen.readAt))
      ? Date.parse(chosen.readAt)
      : now;

  const windows = parseEntryWindows(chosen, fetchedAt, opts?.modelId);
  const resetCredits = parseResetCredits(chosen.resets);
  const balanceDisplay = chosen.balance?.trim();
  if (windows.length === 0 && !resetCredits && !balanceDisplay) {
    return undefined;
  }

  const accounts: ModelUsageAccountSummary[] = [];
  if (sorted.length > 1) {
    const usedIds = new Set<string>();
    sorted.forEach((entry, idx) => {
      const entryFetchedAt =
        entry.readAt && Number.isFinite(Date.parse(entry.readAt))
          ? Date.parse(entry.readAt)
          : fetchedAt;
      const entryWindows = parseEntryWindows(entry, entryFetchedAt, opts?.modelId);
      const entryResets = parseResetCredits(entry.resets);
      const entryBalance = entry.balance?.trim();
      if (entryWindows.length === 0 && !entryResets && !entryBalance) return;
      const label =
        entry.user?.trim() || entry.name?.trim() || `${normalizedKey}#${idx + 1}`;
      const baseId = entry.pin?.trim() || `${normalizedKey}/${label}`;
      const id = usedIds.has(baseId) ? `${baseId}#${idx + 1}` : baseId;
      usedIds.add(id);
      accounts.push({
        id,
        label,
        ...(entry.plan?.trim() ? { plan: entry.plan.trim() } : {}),
        active: entry === chosen,
        windows: entryWindows,
        ...(entryResets ? { resetCredits: entryResets } : {}),
        ...(entryBalance ? { balance: { display: entryBalance } } : {}),
        fetchedAt: entryFetchedAt,
      });
    });
  }

  return {
    provider: "magpie",
    fetchedAt,
    ...(chosen.plan?.trim() ? { plan: chosen.plan.trim() } : {}),
    accountLabel: chosen.name?.trim() || normalizedKey,
    windows,
    ...(resetCredits ? { resetCredits } : {}),
    ...(balanceDisplay ? { balance: { display: balanceDisplay } } : {}),
    ...(accounts.length > 1 ? { accounts } : {}),
  };
}

/**
 * Fetches live quota data from Magpie's official CLI (`magpie quota <provider> --json`)
 * without reading Magpie's internal config/cache files directly.
 */
export function fetchMagpieQuotaViaCli(
  providerKey: string,
  opts?: {
    readonly modelId?: string;
    readonly binary?: string;
    readonly timeoutMs?: number;
  },
): Promise<ModelUsageReport | null> {
  const normalizedKey = providerKey.trim();
  if (
    !normalizedKey ||
    normalizedKey.startsWith("-") ||
    normalizedKey === "group" ||
    normalizedKey === "auto" ||
    normalizedKey === "magpie"
  ) {
    return Promise.resolve(null);
  }
  const binary = opts?.binary ?? "magpie";
  const timeoutMs = opts?.timeoutMs ?? 25_000;
  return new Promise((resolve) => {
    execFile(
      binary,
      ["quota", normalizedKey, "--json"],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(
          parseMagpieQuotaCliOutput(String(stdout), normalizedKey, {
            modelId: opts?.modelId,
          }) ?? null,
        );
      },
    );
  });
}


interface MagpieGroupMemberObj {
  readonly id?: string;
  readonly model?: string;
  readonly off?: boolean;
  readonly disabled?: boolean;
  readonly enabled?: boolean;
}

interface MagpieGroupConfigEntry {
  readonly id?: string;
  readonly former?: readonly string[];
  readonly members?: readonly (string | MagpieGroupMemberObj)[];
  readonly routing?: string;
  readonly mode?: string;
  readonly strategy?: string;
  readonly off?: boolean;
  readonly disabled?: boolean;
  readonly enabled?: boolean;
}

interface MagpieProviderConfigEntry {
  readonly id?: string;
  readonly off?: boolean;
  readonly disabled?: boolean;
  readonly enabled?: boolean;
}

function isDisabledFlag(entry: {
  readonly off?: boolean;
  readonly disabled?: boolean;
  readonly enabled?: boolean;
}): boolean {
  return entry.off === true || entry.disabled === true || entry.enabled === false;
}

function readJsonSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function collectGroupsFromRaw(
  raw: unknown,
  groupsById: Map<string, MagpieGroupConfigEntry>,
): void {
  if (!raw || typeof raw !== "object") return;
  const record = raw as Record<string, unknown>;
  const candidates: unknown[] = [];
  if (Array.isArray(raw)) {
    candidates.push(...raw);
  } else {
    if (Array.isArray(record.groups)) {
      candidates.push(...record.groups);
    }
    if (record.routing && typeof record.routing === "object") {
      const routingRec = record.routing as Record<string, unknown>;
      if (Array.isArray(routingRec.groups)) {
        candidates.push(...routingRec.groups);
      }
    }
    if (typeof record.id === "string" && Array.isArray(record.members)) {
      candidates.push(record);
    }
  }
  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const entry = item as MagpieGroupConfigEntry;
    const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    if (!id) continue;
    if (!groupsById.has(id)) {
      groupsById.set(id, entry);
    }
    if (Array.isArray(entry.former)) {
      for (const alias of entry.former) {
        if (typeof alias !== "string") continue;
        const normAlias = alias.trim().toLowerCase();
        if (normAlias && !groupsById.has(normAlias)) {
          groupsById.set(normAlias, entry);
        }
      }
    }
  }
}

function stripGroupPrefix(modelId: string): string | undefined {
  const trimmed = modelId.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("group/")) {
    return trimmed.slice("group/".length).trim();
  }
  if (lower.startsWith("auto/")) {
    return trimmed.slice("auto/".length).trim();
  }
  return undefined;
}

function loadMagpieRoutingSnapshot(configDir: string): {
  readonly groupsById: Map<string, MagpieGroupConfigEntry>;
  readonly disabledProviders: Set<string>;
} {
  const groupsById = new Map<string, MagpieGroupConfigEntry>();
  const disabledProviders = new Set<string>();

  const providersRaw = readJsonSafe(path.join(configDir, "providers.json"));
  if (providersRaw && typeof providersRaw === "object") {
    const provList = (providersRaw as Record<string, unknown>).providers;
    if (Array.isArray(provList)) {
      for (const item of provList) {
        if (!item || typeof item !== "object") continue;
        const prov = item as MagpieProviderConfigEntry;
        const pid = typeof prov.id === "string" ? prov.id.trim().toLowerCase() : "";
        if (pid && isDisabledFlag(prov)) {
          disabledProviders.add(pid);
        }
      }
    }
    collectGroupsFromRaw(providersRaw, groupsById);
  }

  collectGroupsFromRaw(readJsonSafe(path.join(configDir, "settings.json")), groupsById);

  const routingDir = path.join(configDir, "routing");
  try {
    const entries = fs
      .readdirSync(routingDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const name of entries) {
      collectGroupsFromRaw(readJsonSafe(path.join(routingDir, name)), groupsById);
    }
  } catch {
    // routing directory may not exist or contain only .jsonl logs
  }

  return { groupsById, disabledProviders };
}

function resolveMagpieGroupStrategy(group: MagpieGroupConfigEntry): "order" | "pace" {
  const raw = (group.routing ?? group.mode ?? group.strategy ?? "order")
    .trim()
    .toLowerCase();
  return raw === "order" || raw === "" ? "order" : "pace";
}

function extractGroupMemberString(
  rawMember: string | MagpieGroupMemberObj,
): string | undefined {
  if (typeof rawMember === "string") {
    const trimmed = rawMember.trim();
    return trimmed || undefined;
  }
  if (rawMember && typeof rawMember === "object") {
    if (isDisabledFlag(rawMember)) return undefined;
    const trimmed = (rawMember.id ?? rawMember.model ?? "").trim();
    return trimmed || undefined;
  }
  return undefined;
}

/**
 * Resolves a Magpie routing group (`group/<id>` or `auto/<id>`) to its first
 * enabled concrete target model by reading Magpie's internal routing config
 * (`providers.json`, `settings.json`, and `routing/*.json`), recursing through
 * nested groups and skipping disabled providers/members.
 *
 * Internal file dependency (kept intentionally): Magpie's `magpie groups` /
 * `magpie group <id>` only outputs human-readable text without `--json`, and
 * `/v1/models` does not list routing group member chains. Replace with a
 * structured public CLI/API once Magpie provides one.
 */
export function resolveMagpieGroupTargetFromConfig(
  configDir: string,
  modelId: string,
): string | undefined {
  const initialGroupId = stripGroupPrefix(modelId);
  if (!initialGroupId) return undefined;

  const { groupsById, disabledProviders } = loadMagpieRoutingSnapshot(configDir);

  const visited = new Set<string>();
  const resolveGroupId = (groupId: string): string | undefined => {
    const key = groupId.trim().toLowerCase();
    if (!key || visited.has(key) || visited.size > 32) return undefined;
    visited.add(key);

    const group = groupsById.get(key) ?? groupsById.get(`auto-${key}`);
    if (!group || isDisabledFlag(group) || !Array.isArray(group.members)) {
      return undefined;
    }

    for (const rawMember of group.members) {
      const memberStr = extractGroupMemberString(rawMember);
      if (!memberStr) continue;

      const nestedGroupId = stripGroupPrefix(memberStr);
      if (nestedGroupId) {
        const nestedResolved = resolveGroupId(nestedGroupId);
        if (nestedResolved) return nestedResolved;
        continue;
      }

      const slashIdx = memberStr.indexOf("/");
      if (slashIdx > 0) {
        const providerId = memberStr.slice(0, slashIdx).trim().toLowerCase();
        if (disabledProviders.has(providerId)) continue;
      }
      return memberStr;
    }
    return undefined;
  };

  return resolveGroupId(initialGroupId);
}

/**
 * Expands a Magpie routing group (`group/<id>` or `auto/<id>`) into an ordered
 * candidate list for Core route-redirect matching.
 *
 * - Top-level `pace` (or non-`order`) groups are returned atomically with
 *   `strategy: "pace"` so Core never splits Magpie's multi-account pooling.
 * - Top-level `order` groups recursively unfold nested `order` groups while
 *   skipping disabled members/providers, and preserve nested `pace` groups
 *   (e.g. `group/deepseek-v4.1-flash`) as atomic candidate entries.
 */
export function resolveMagpieGroupCandidatesFromConfig(
  configDir: string,
  modelId: string,
): { readonly candidates: readonly string[]; readonly strategy: "order" | "pace" } | undefined {
  const trimmedModelId = modelId.trim();
  const initialGroupId = stripGroupPrefix(trimmedModelId);
  if (!initialGroupId) return undefined;

  const { groupsById, disabledProviders } = loadMagpieRoutingSnapshot(configDir);
  const initialKey = initialGroupId.trim().toLowerCase();
  const topGroup = groupsById.get(initialKey) ?? groupsById.get(`auto-${initialKey}`);
  if (!topGroup || isDisabledFlag(topGroup) || !Array.isArray(topGroup.members)) {
    return undefined;
  }

  const topStrategy = resolveMagpieGroupStrategy(topGroup);
  if (topStrategy !== "order") {
    return { candidates: [trimmedModelId], strategy: "pace" };
  }

  const out: string[] = [];
  const seenCandidates = new Set<string>();
  const pushCandidate = (candidate: string) => {
    if (!candidate || seenCandidates.has(candidate)) return;
    seenCandidates.add(candidate);
    out.push(candidate);
  };

  const visitedGroups = new Set<string>();
  const expandOrderGroup = (groupId: string): void => {
    const key = groupId.trim().toLowerCase();
    if (!key || visitedGroups.has(key) || visitedGroups.size > 32) return;
    visitedGroups.add(key);

    const group = groupsById.get(key) ?? groupsById.get(`auto-${key}`);
    if (!group || isDisabledFlag(group) || !Array.isArray(group.members)) {
      return;
    }

    for (const rawMember of group.members) {
      const memberStr = extractGroupMemberString(rawMember);
      if (!memberStr) continue;

      const nestedGroupId = stripGroupPrefix(memberStr);
      if (nestedGroupId) {
        const nestedKey = nestedGroupId.trim().toLowerCase();
        const nestedGroup =
          groupsById.get(nestedKey) ?? groupsById.get(`auto-${nestedKey}`);
        if (!nestedGroup || isDisabledFlag(nestedGroup)) continue;
        if (resolveMagpieGroupStrategy(nestedGroup) !== "order") {
          // Preserve nested pace/dynamic-balancing groups atomically.
          pushCandidate(memberStr);
          continue;
        }
        expandOrderGroup(nestedGroupId);
        continue;
      }

      const slashIdx = memberStr.indexOf("/");
      if (slashIdx > 0) {
        const providerId = memberStr.slice(0, slashIdx).trim().toLowerCase();
        if (disabledProviders.has(providerId)) continue;
      }
      pushCandidate(memberStr);
    }
  };

  expandOrderGroup(initialGroupId);
  if (out.length === 0) return undefined;
  return { candidates: out, strategy: "order" };
}
