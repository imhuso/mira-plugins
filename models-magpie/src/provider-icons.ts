import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface MagpieUpstreamProviderMeta {
  readonly id: string;
  readonly name?: string;
  readonly icon?: string;
}

export interface MagpieRoutingGroupMeta {
  readonly id: string;
  readonly name?: string;
  readonly note?: string;
}

export interface MagpieProviderMetaLookup {
  readonly owner?: string;
  readonly group?: string;
  readonly modelId?: string;
}

export interface MagpieProviderMetaIndex {
  resolve(lookup: MagpieProviderMetaLookup): MagpieUpstreamProviderMeta | undefined;
  resolveGroup?(modelId: string): MagpieRoutingGroupMeta | undefined;
}

const MAX_ICON_BYTES = 128 * 1024;
const ALLOWED_DATA_IMAGE_RE =
  /^data:image\/(svg\+xml|png|jpeg|jpg|webp|gif|x-icon|vnd\.microsoft\.icon)(;charset=[^;,]+)?(;base64)?,/i;
const UNSAFE_SVG_CONTENT_RE = /<script\b|javascript:|on[a-z]+\s*=/i;
const BRAND_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};

const ROUTING_SEGMENT_RE =
  /^(routing|routing[\s_-]?groups?|auto|group|路由组)$/i;

function normalizeExactKey(raw?: string): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function normalizeCompactKey(raw?: string): string | undefined {
  const exact = normalizeExactKey(raw);
  if (!exact) return undefined;
  const compact = exact.replace(/[\s_-]+/g, "");
  return compact || undefined;
}

function isSafeSvgText(svg: string): boolean {
  return !UNSAFE_SVG_CONTENT_RE.test(svg);
}

function isSafeDataImageUri(raw: string): boolean {
  if (raw.length > MAX_ICON_BYTES * 2) return false;
  const match = ALLOWED_DATA_IMAGE_RE.exec(raw);
  if (!match) return false;
  const subtype = match[1]?.toLowerCase();
  if (subtype === "svg+xml") {
    const commaIdx = raw.indexOf(",");
    if (commaIdx === -1) return false;
    const payload = raw.slice(commaIdx + 1);
    const isBase64 = Boolean(match[3]);
    try {
      const decoded = isBase64
        ? Buffer.from(payload, "base64").toString("utf8")
        : decodeURIComponent(payload);
      return isSafeSvgText(decoded);
    } catch {
      return false;
    }
  }
  return true;
}

function readCachedIconAsDataUri(
  configDir: string,
  cachedValue: string,
): string | undefined {
  if (!cachedValue.startsWith("file:")) return undefined;
  const filename = cachedValue.slice("file:".length).trim();
  if (!filename || path.basename(filename) !== filename) return undefined;
  const ext = path.extname(filename).toLowerCase();
  const mime = EXT_TO_MIME[ext];
  if (!mime) return undefined;

  const fullPath = path.join(configDir, "icons", filename);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ICON_BYTES) {
      return undefined;
    }
    const buf = fs.readFileSync(fullPath);
    if (mime === "image/svg+xml" && !isSafeSvgText(buf.toString("utf8"))) {
      return undefined;
    }
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a Magpie provider `icon` field into a frontend-safe value:
 * - Safe `data:image/*` URIs are passed through.
 * - `http(s)://` URLs are first resolved against `<configDir>/plugin-icons.json`
 *   + `<configDir>/icons/<file>` (keyed by `sha256(url).slice(0, 32)`) and inlined
 *   as `data:<mime>;base64,...` so desktop & remote shells need no external network.
 * - Otherwise `https://` URLs or simple brand keys (e.g. `gemini-color`, `openrouter`)
 *   are returned as-is.
 */
export function resolveMagpieIconValue(
  rawIcon: unknown,
  configDir: string,
  iconCache: Readonly<Record<string, string>>,
): string | undefined {
  if (typeof rawIcon !== "string") return undefined;
  const trimmed = rawIcon.trim();
  if (!trimmed) return undefined;

  if (trimmed.toLowerCase().startsWith("data:")) {
    return isSafeDataImageUri(trimmed) ? trimmed : undefined;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const hash = crypto
      .createHash("sha256")
      .update(trimmed)
      .digest("hex")
      .slice(0, 32);
    const cached = iconCache[hash];
    if (typeof cached === "string") {
      const inlined = readCachedIconAsDataUri(configDir, cached);
      if (inlined) return inlined;
    }
    return trimmed.toLowerCase().startsWith("https://") ? trimmed : undefined;
  }

  if (BRAND_KEY_RE.test(trimmed)) {
    return trimmed.replace(/-(color|mono)$/i, "");
  }

  return undefined;
}

function readJsonSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

interface RawMagpieProviderEntry {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly preset?: unknown;
  readonly icon?: unknown;
}

/**
 * Loads Magpie's local upstream provider metadata (`providers.json`,
 * `plugin-providers.json`, and `plugin-icons.json` + `icons/`) into a lookup index.
 * Missing or unreadable files are ignored gracefully so remote/headless gateways still work.
 */
export function loadMagpieProviderMetaIndex(
  configDir: string,
): MagpieProviderMetaIndex {
  const rawIconCache = readJsonSafe(path.join(configDir, "plugin-icons.json"));
  const iconCache: Record<string, string> = {};
  if (rawIconCache && typeof rawIconCache === "object" && !Array.isArray(rawIconCache)) {
    for (const [k, v] of Object.entries(rawIconCache as Record<string, unknown>)) {
      if (typeof v === "string") {
        iconCache[k] = v;
      }
    }
  }

  const byId = new Map<string, { id: string; name?: string; icon?: string; aliases: Set<string> }>();

  const upsert = (entry: RawMagpieProviderEntry) => {
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) return;
    const idKey = id.toLowerCase();
    const name =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name.trim()
        : undefined;
    const icon = resolveMagpieIconValue(entry.icon, configDir, iconCache);
    const preset =
      typeof entry.preset === "string" && entry.preset.trim().length > 0
        ? entry.preset.trim()
        : undefined;

    const existing = byId.get(idKey);
    if (existing) {
      if (name) existing.name = name;
      if (icon) existing.icon = icon;
      existing.aliases.add(id);
      if (name) existing.aliases.add(name);
      if (preset) existing.aliases.add(preset);
    } else {
      const aliases = new Set<string>([id]);
      if (name) aliases.add(name);
      if (preset) aliases.add(preset);
      byId.set(idKey, { id, name, icon, aliases });
    }
  };

  // 1. Read providers.json (built-in presets, user-configured providers, and routing groups)
  const rawProvidersFile = readJsonSafe(path.join(configDir, "providers.json"));
  const groupById = new Map<string, MagpieRoutingGroupMeta>();
  if (rawProvidersFile && typeof rawProvidersFile === "object") {
    const list = Array.isArray(rawProvidersFile)
      ? rawProvidersFile
      : Array.isArray((rawProvidersFile as { providers?: unknown }).providers)
        ? ((rawProvidersFile as { providers: unknown[] }).providers)
        : [];
    for (const item of list) {
      if (item && typeof item === "object") {
        upsert(item as RawMagpieProviderEntry);
      }
    }
    const rawGroups = Array.isArray((rawProvidersFile as { groups?: unknown }).groups)
      ? ((rawProvidersFile as { groups: unknown[] }).groups)
      : [];
    for (const rawGroup of rawGroups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const g = rawGroup as { id?: unknown; name?: unknown; note?: unknown };
      const id = typeof g.id === "string" ? g.id.trim() : "";
      if (!id) continue;
      const name =
        typeof g.name === "string" && g.name.trim().length > 0
          ? g.name.trim()
          : undefined;
      const note =
        typeof g.note === "string" && g.note.trim().length > 0
          ? g.note.trim()
          : undefined;
      groupById.set(id.toLowerCase(), {
        id,
        ...(name ? { name } : {}),
        ...(note ? { note } : {}),
      });
    }
  }

  // 2. Read plugin-providers.json (Magpie plugins: Sub2API, Open Design, Antigravity CLI, etc.)
  const rawPluginProviders = readJsonSafe(path.join(configDir, "plugin-providers.json"));
  if (Array.isArray(rawPluginProviders)) {
    for (const item of rawPluginProviders) {
      if (item && typeof item === "object") {
        upsert(item as RawMagpieProviderEntry);
      }
    }
  }

  const exactMap = new Map<string, MagpieUpstreamProviderMeta>();
  const compactMap = new Map<string, MagpieUpstreamProviderMeta>();

  for (const record of byId.values()) {
    const meta: MagpieUpstreamProviderMeta = {
      id: record.id,
      ...(record.name ? { name: record.name } : {}),
      ...(record.icon ? { icon: record.icon } : {}),
    };
    for (const alias of record.aliases) {
      const exact = normalizeExactKey(alias);
      if (exact && !exactMap.has(exact)) {
        exactMap.set(exact, meta);
      }
      const compact = normalizeCompactKey(alias);
      if (compact && !compactMap.has(compact)) {
        compactMap.set(compact, meta);
      }
    }
  }

  const findByCandidate = (raw?: string): MagpieUpstreamProviderMeta | undefined => {
    const exact = normalizeExactKey(raw);
    if (!exact || ROUTING_SEGMENT_RE.test(exact)) return undefined;
    const exactHit = exactMap.get(exact);
    if (exactHit) return exactHit;
    const compact = normalizeCompactKey(raw);
    return compact ? compactMap.get(compact) : undefined;
  };

  return {
    resolve(lookup: MagpieProviderMetaLookup): MagpieUpstreamProviderMeta | undefined {
      const firstSeg = (() => {
        const id = lookup.modelId?.trim();
        if (!id) return undefined;
        const slashIdx = id.indexOf("/");
        return slashIdx > 0 ? id.slice(0, slashIdx) : undefined;
      })();

      return (
        findByCandidate(lookup.owner) ??
        findByCandidate(lookup.group) ??
        findByCandidate(firstSeg)
      );
    },
    resolveGroup(modelId: string): MagpieRoutingGroupMeta | undefined {
      const trimmed = modelId.trim();
      if (!trimmed) return undefined;
      const bare = trimmed.replace(/^(group|auto)\//i, "").trim().toLowerCase();
      if (!bare) return undefined;
      return groupById.get(bare);
    },
  };
}
