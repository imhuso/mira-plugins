import pluginReadme from "../README.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest, type Unsubscribe } from "@mira/kernel";
import {
  formatMiraClientUserAgent,
  MODEL_PROVIDER_EXTENSION_POINT,
  resolveMiraProductVersionFromEnv,
  type ModelInfo,
  type ModelProvider,
  type ModelProviderStatusCode,
  type ModelProviderTestResult,
  type ModelUsageReport,
} from "@mira/model-api";
import {
  STATUS_CONTRIBUTION_POINT,
  type StatusItem,
  type StatusItemContributor,
} from "@mira/ui-api";
import { z } from "zod";
import {
  loadMagpieProviderMetaIndex,
  type MagpieProviderMetaIndex,
} from "./provider-icons.ts";
import {
  defaultMagpieConfigDir,
  extractRouteAlerts,
  extractServedModelFromRoute,
  fetchMagpieQuotaViaCli,
  quotaKeyFromModel,
  readLastMagpieRoute,
  resolveMagpieGroupCandidatesFromConfig,
  resolveMagpieGroupTargetFromConfig,
  SLOW_TTFT_MS,
} from "./telemetry.ts";

export {
  loadMagpieProviderMetaIndex,
  resolveMagpieIconValue,
  type MagpieProviderMetaIndex,
  type MagpieProviderMetaLookup,
  type MagpieRoutingGroupMeta,
  type MagpieUpstreamProviderMeta,
} from "./provider-icons.ts";

export {
  defaultMagpieConfigDir,
  extractRouteAlerts,
  extractServedModelFromRoute,
  fetchMagpieQuotaViaCli,
  formatServedModelShort,
  parseMagpieQuotaCliOutput,
  quotaKeyFromModel,
  readLastMagpieRoute,
  resolveMagpieGroupCandidatesFromConfig,
  resolveMagpieGroupTargetFromConfig,
  routeModelMatches,
  SLOW_TTFT_MS,
} from "./telemetry.ts";

export const MAGPIE_PROVIDER_ID = "magpie" as const;
export const MAGPIE_SECRET_ID = "magpie" as const;
export const MAGPIE_KEY_SETUP_HINT = "magpie gateway-key add mira" as const;
export const MAGPIE_YIELDED_MESSAGE = en.messages["status.yieldedToRuntime"];

type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string;

const defaultT: Translate = (key, params) => {
  const template = (en.messages as Readonly<Record<string, string>>)[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};

declare const __MIRA_BUILD_VERSION__: string | undefined;

/**
 * Mira product version used in the gateway User-Agent. Bundled builds carry
 * `__MIRA_BUILD_VERSION__`; the CLI publishes `MIRA_CORE_VERSION` for source
 * runs (dev, tests) before Core and plugins start.
 */
export function resolveMiraMagpieVersion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveMiraProductVersionFromEnv(env, {
    buildVersion:
      typeof __MIRA_BUILD_VERSION__ === "string"
        ? __MIRA_BUILD_VERSION__
        : undefined,
  });
}

export const MIRA_MAGPIE_USER_AGENT: string = `Mira/${resolveMiraMagpieVersion()}`;
export const MIRA_MAGPIE_DEV_USER_AGENT: string = `Mira-Dev/${resolveMiraMagpieVersion()}`;
export const DEFAULT_MAGPIE_PROBE_PORTS = [3425, 8317, 8080, 3000, 8787] as const;

/**
 * Resolves the client `User-Agent` sent to Magpie gateway so isolated dev
 * (`~/.mira-dev`) and smoke-test (`mira-smoke-*`) homes are attributed under
 * `Mira-Dev` instead of polluting production `Mira` gateway metrics.
 */
export function resolveMiraMagpieUserAgent(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const miraHome = env.MIRA_HOME?.trim();
  const isDevHome = Boolean(
    miraHome && path.resolve(miraHome) !== path.resolve(homeDir, ".mira"),
  );
  return formatMiraClientUserAgent({
    env,
    isDevHome,
    version: resolveMiraMagpieVersion(env),
  });
}

export const magpieSettingsSchema = z.object({
  baseUrl: z
    .string()
    .default("")
    .describe("Magpie gateway base URL (e.g. http://127.0.0.1:3425/v1). Leave blank to auto-detect on 127.0.0.1."),
  secretId: z
    .string()
    .default(MAGPIE_SECRET_ID)
    .describe(`Keychain secret ID for gateway key (run: ${MAGPIE_KEY_SETUP_HINT})`),
  apiOverride: z
    .string()
    .default("")
    .describe("Optional protocol override for all models (leave empty for per-model auto selection)"),
});

export type MagpiePluginSettings = z.output<typeof magpieSettingsSchema>;

export interface MagpiePluginStatus {
  readonly yieldedToPi: boolean;
  readonly statusCode?: ModelProviderStatusCode;
  readonly message?: string;
  readonly detectedBaseUrl?: string;
  readonly setupHint: string;
}

export interface ModelsMagpiePluginOptions {
  readonly fetchImpl?: typeof fetch;
  readonly probePorts?: readonly number[];
  readonly probeTimeoutMs?: number;
  readonly configDir?: string;
  /** Delay (ms) after turn.end before reading gateway routing logs (default 600). */
  readonly routeLogDelayMs?: number;
  /** Optional override for fetching provider quota (defaults to `magpie quota <provider> --json`). */
  readonly quotaFetcher?: (
    providerKey: string,
    opts?: { readonly modelId?: string },
  ) => Promise<ModelUsageReport | null | undefined>;
  /** In-memory TTL (ms) for CLI quota responses (default 5 minutes). */
  readonly quotaCacheTtlMs?: number;
  /** Max time (ms) non-refresh `getUsage` waits on a cold fetch before returning null and updating async (default 150ms). */
  readonly quotaColdWaitMs?: number;
  /** Optional explicit User-Agent override (defaults to `resolveMiraMagpieUserAgent()`). */
  readonly userAgent?: string;
}

interface SecretLookupService {
  get(refOrId: string): Promise<string | undefined>;
}

interface ModelServiceLike {
  hasRuntimeProvider?(id: string): boolean;
  invalidateUsageCache?(providerId?: string): void;
}

interface SessionLookupService {
  getSession?(id: string): {
    readonly id: string;
    readonly runtimeSessionId?: string;
    readonly model?: { readonly id: string; readonly provider?: string };
    readonly servedModel?: { readonly id: string; readonly via: string };
  } | undefined;
}

const NATIVE_ENDPOINT_TO_PROTOCOL: Readonly<Record<string, string>> = {
  "/v1/messages": "anthropic-messages",
  "/v1/responses": "openai-responses",
  "/v1/chat/completions": "openai-completions",
};

const NATIVE_PROTOCOL_PRIORITY = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
] as const;

function selectMagpieProtocolById(modelId: string): string {
  const trimmed = modelId.trim();
  if (/claude/i.test(trimmed)) {
    return "anthropic-messages";
  }
  const slashIdx = trimmed.lastIndexOf("/");
  const bareModel = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).replace(
    /^auto-/i,
    "",
  );
  if (
    /^(gpt|o1|o3|o4|codex|chatgpt|openai)/i.test(bareModel) ||
    /^(codex|openai)\//i.test(trimmed)
  ) {
    return "openai-responses";
  }
  return "openai-completions";
}

/**
 * Maps `/v1/models` `native_endpoints` to a PI protocol adapter:
 * - `/v1/messages` -> `anthropic-messages`
 * - `/v1/responses` -> `openai-responses`
 * - `/v1/chat/completions` -> `openai-completions`
 * When multiple supported endpoints are advertised (e.g. multi-protocol upstreams),
 * prefers the ID heuristic if it is among them, otherwise follows
 * `anthropic-messages > openai-responses > openai-completions`.
 */
export function selectProtocolFromNativeEndpoints(
  modelId: string,
  nativeEndpoints: unknown,
): string | undefined {
  if (!Array.isArray(nativeEndpoints) || nativeEndpoints.length === 0) {
    return undefined;
  }
  const mapped: string[] = [];
  for (const raw of nativeEndpoints) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase().replace(/\/+$/, "");
    const protocol = NATIVE_ENDPOINT_TO_PROTOCOL[normalized];
    if (protocol && !mapped.includes(protocol)) {
      mapped.push(protocol);
    }
  }
  if (mapped.length === 0) {
    return undefined;
  }
  if (mapped.length === 1) {
    return mapped[0];
  }
  const heuristic = selectMagpieProtocolById(modelId);
  if (mapped.includes(heuristic)) {
    return heuristic;
  }
  for (const candidate of NATIVE_PROTOCOL_PRIORITY) {
    if (mapped.includes(candidate)) {
      return candidate;
    }
  }
  return mapped[0];
}

/**
 * Selects the PI protocol adapter for a magpie model:
 * 1. Explicit `apiOverride` (when non-empty)
 * 2. Gateway `/v1/models` `native_endpoints` (when non-empty and recognized)
 * 3. Model ID heuristic fallback (used for routing groups where `native_endpoints` is null):
 *    - Claude family -> `anthropic-messages`
 *    - OpenAI family -> `openai-responses`
 *    - Everything else -> `openai-completions`
 */
export function selectMagpieProtocol(
  modelId: string,
  apiOverride?: string,
  nativeEndpoints?: readonly string[] | null,
): string {
  const override = apiOverride?.trim();
  if (override) {
    return override;
  }
  const fromNative = selectProtocolFromNativeEndpoints(modelId, nativeEndpoints);
  if (fromNative) {
    return fromNative;
  }
  return selectMagpieProtocolById(modelId);
}

function buildModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/**
 * Parses `addr` from `~/.config/magpie/gateway.json` (e.g. `"127.0.0.1:3425"`,
 * `":3425"`, `"0.0.0.0:3425"`, or `"http://127.0.0.1:3425"`) into a normalized
 * Magpie gateway base URL (`http://<host>:<port>/v1`).
 */
export function parseMagpieGatewayAddr(addr: unknown): string | undefined {
  if (typeof addr !== "string") return undefined;
  const trimmed = addr.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.hostname === "0.0.0.0" ||
        parsed.hostname === "::" ||
        parsed.hostname === "[::]"
      ) {
        parsed.hostname = "127.0.0.1";
      }
      return normalizeBaseUrl(parsed.toString());
    } catch {
      return undefined;
    }
  }
  let hostPort = trimmed;
  if (hostPort.startsWith(":")) {
    hostPort = `127.0.0.1${hostPort}`;
  } else if (hostPort.startsWith("0.0.0.0:")) {
    hostPort = `127.0.0.1:${hostPort.slice("0.0.0.0:".length)}`;
  } else if (hostPort.startsWith("[::]:")) {
    hostPort = `127.0.0.1:${hostPort.slice("[::]:".length)}`;
  }
  try {
    const parsed = new URL(`http://${hostPort}`);
    if (!parsed.hostname || !parsed.port) return undefined;
    return normalizeBaseUrl(parsed.toString());
  } catch {
    return undefined;
  }
}

/**
 * Reads the advertised gateway address from `<configDir>/gateway.json`
 * (written by Magpie whenever its gateway is running; matches `magpie status --json`).
 */
export function readMagpieGatewayBaseUrl(configDir: string): string | undefined {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(configDir, "gateway.json"), "utf8"),
    ) as { addr?: unknown };
    return parseMagpieGatewayAddr(raw?.addr);
  } catch {
    return undefined;
  }
}

async function probeMagpieCandidate(
  candidate: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  userAgent: string,
  controller: AbortController,
): Promise<string | undefined> {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${candidate}/models`, {
      headers: {
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return undefined;
    }
    if (res.status === 401 || res.status === 403) {
      return candidate;
    }
    if (res.status === 200) {
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("json")) {
        return undefined;
      }
      try {
        const body = (await res.json()) as { data?: unknown };
        if (body && typeof body === "object" && Array.isArray(body.data)) {
          return candidate;
        }
      } catch {
        // Malformed JSON; not a magpie gateway.
      }
    }
  } catch {
    // Endpoint not listening or timed out; continue probing.
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

export async function probeLocalMagpie(
  ports: readonly number[],
  fetchImpl: typeof fetch,
  timeoutMs = 350,
  userAgent: string = resolveMiraMagpieUserAgent(),
): Promise<string | undefined> {
  if (ports.length === 0) return undefined;

  const controllers = ports.map(() => new AbortController());

  // Probe all candidate ports in parallel while preserving exact port-list priority order.
  return new Promise<string | undefined>((resolve) => {
    const settled = new Array<boolean>(ports.length).fill(false);
    const values = new Array<string | undefined>(ports.length).fill(undefined);
    let resolved = false;

    const tryResolve = () => {
      if (resolved) return;
      for (let i = 0; i < ports.length; i++) {
        if (!settled[i]) return;
        if (values[i] !== undefined) {
          resolved = true;
          for (let j = i + 1; j < controllers.length; j++) {
            controllers[j]!.abort();
          }
          resolve(values[i]);
          return;
        }
      }
      resolved = true;
      resolve(undefined);
    };

    for (let i = 0; i < ports.length; i++) {
      void probeMagpieCandidate(
        `http://127.0.0.1:${ports[i]!}/v1`,
        fetchImpl,
        timeoutMs,
        userAgent,
        controllers[i]!,
      ).then((result) => {
        settled[i] = true;
        values[i] = result;
        tryResolve();
      });
    }
  });
}

/**
 * Discovers the local Magpie gateway: first reads `<configDir>/gateway.json`
 * (`addr` field) and verifies reachability; if missing, invalid, or unreachable,
 * falls back to probing `ports` on `127.0.0.1`.
 */
export async function discoverLocalMagpie(
  configDir: string,
  ports: readonly number[],
  fetchImpl: typeof fetch,
  timeoutMs = 350,
  userAgent: string = resolveMiraMagpieUserAgent(),
): Promise<string | undefined> {
  const fromGatewayJson = readMagpieGatewayBaseUrl(configDir);
  if (fromGatewayJson) {
    const verified = await probeMagpieCandidate(
      fromGatewayJson,
      fetchImpl,
      timeoutMs,
      userAgent,
      new AbortController(),
    );
    if (verified) {
      return verified;
    }
  }
  return probeLocalMagpie(ports, fetchImpl, timeoutMs, userAgent);
}

const KNOWN_MAGPIE_PROTOCOLS = new Set([
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
]);

interface MagpieGatewayModel {
  id: string;
  name?: string;
  display_name?: string;
  description?: string;
  magpie_label?: string;
  owned_by?: string;
  native_endpoints?: readonly string[] | null;
  api?: string;
  protocol?: string;
  context_window?: number;
  context_length?: number;
  max_output_tokens?: number;
  reasoning?: boolean;
  reasoning_levels?: unknown;
  tool_call?: boolean;
  modalities?: {
    input?: unknown;
  };
  pricing?: {
    prompt?: number | string;
    completion?: number | string;
    input_cache_read?: number | string;
    input_cache_write?: number | string;
    cache_read?: number | string;
    cache_write?: number | string;
  };
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.length > 0);
  return items.length > 0 ? items : undefined;
}

function toPerMTok(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Number((num * 1e6).toPrecision(12));
}

function isMagpieRoutingTag(raw?: string): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  return (
    lower === "routing" ||
    lower === "routing group" ||
    lower === "routing-group" ||
    lower === "routing_group" ||
    lower === "routing groups" ||
    lower === "routing-groups" ||
    lower === "routing_groups" ||
    lower === "auto" ||
    lower === "group" ||
    lower === "路由组"
  );
}

export function upstreamOf(item: {
  id: string;
  magpie_label?: string;
  owned_by?: string;
}): string {
  const routingLabel = en.messages["group.routing"];
  const label = item.magpie_label?.trim();
  if (label) {
    const sepIdx = label.lastIndexOf(" · ");
    if (sepIdx !== -1) {
      const tail = label.slice(sepIdx + 3).trim();
      if (tail) {
        return isMagpieRoutingTag(tail) ? routingLabel : tail;
      }
    }
  }
  const ownedBy = item.owned_by?.trim();
  if (ownedBy) {
    return isMagpieRoutingTag(ownedBy) ? routingLabel : ownedBy;
  }
  const slashIdx = item.id.indexOf("/");
  const firstSeg = slashIdx !== -1 ? item.id.slice(0, slashIdx) : item.id;
  return isMagpieRoutingTag(firstSeg) ? routingLabel : firstSeg;
}

const MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS = 128_000;
const INFLATED_OUTPUT_TOKENS_FALLBACK = 65_536;
const INFLATED_CONTEXT_WINDOW_FLOOR = 32_768;

export function sanitizeMagpieMaxOutputTokens(
  rawMaxOutput: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (
    typeof rawMaxOutput !== "number" ||
    !Number.isFinite(rawMaxOutput) ||
    rawMaxOutput <= 0
  ) {
    return undefined;
  }
  const floored = Math.floor(rawMaxOutput);
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > INFLATED_CONTEXT_WINDOW_FLOOR &&
    floored >= Math.floor(contextWindow)
  ) {
    return Math.min(INFLATED_OUTPUT_TOKENS_FALLBACK, Math.floor(contextWindow));
  }
  if (floored > MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS) {
    return INFLATED_OUTPUT_TOKENS_FALLBACK;
  }
  return floored;
}

async function fetchMagpieModels(
  baseUrl: string,
  apiKey: string | undefined,
  apiOverride: string,
  fetchImpl: typeof fetch,
  userAgent: string = resolveMiraMagpieUserAgent(),
  configDir?: string,
  t: Translate = defaultT,
): Promise<readonly ModelInfo[]> {
  if (!baseUrl) {
    throw new Error(
      "Magpie gateway baseUrl is not configured and could not be auto-detected on 127.0.0.1",
    );
  }
  const url = buildModelsUrl(baseUrl);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": userAgent,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const res = await fetchImpl(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const contentType = res.headers.get("content-type") ?? "unknown";
  if (res.status >= 300 && res.status < 400) {
    throw new Error(t("error.notJson", { url, contentType }));
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} from ${url}`);
  }
  if (!contentType.toLowerCase().includes("json")) {
    throw new Error(t("error.notJson", { url, contentType }));
  }
  let body: { data?: MagpieGatewayModel[] };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new Error(t("error.notJson", { url, contentType }));
  }
  const items = Array.isArray(body?.data) ? body.data : [];
  const providerMetaIndex: MagpieProviderMetaIndex | undefined = configDir
    ? loadMagpieProviderMetaIndex(configDir)
    : undefined;
  const mapped = items
    .filter(
      (item): item is MagpieGatewayModel =>
        typeof item?.id === "string" && item.id.length > 0,
    )
    .map((item) => {
      const ctxWin = item.context_window ?? item.context_length;
      const maxOutputTokens = sanitizeMagpieMaxOutputTokens(
        item.max_output_tokens,
        ctxWin,
      );
      const declaredProtocol = (item.api ?? item.protocol ?? "").trim();
      const nativeProtocol = selectProtocolFromNativeEndpoints(
        item.id,
        item.native_endpoints,
      );
      const protocol = apiOverride?.trim()
        ? apiOverride.trim()
        : nativeProtocol ??
          (KNOWN_MAGPIE_PROTOCOLS.has(declaredProtocol)
            ? declaredProtocol
            : selectMagpieProtocol(item.id));
      const inputModalities = toStringArray(item.modalities?.input);
      const reasoningLevels = toStringArray(item.reasoning_levels);
      const inputPerMTok = toPerMTok(item.pricing?.prompt);
      const outputPerMTok = toPerMTok(item.pricing?.completion);
      const cacheReadPerMTok = toPerMTok(
        item.pricing?.input_cache_read ?? item.pricing?.cache_read,
      );
      const cacheWritePerMTok = toPerMTok(
        item.pricing?.input_cache_write ?? item.pricing?.cache_write,
      );
      const hasPricing =
        inputPerMTok !== undefined ||
        outputPerMTok !== undefined ||
        cacheReadPerMTok !== undefined ||
        cacheWritePerMTok !== undefined;
      const rawGroup = upstreamOf(item);
      const isRoutingGroup = isMagpieRoutingTag(rawGroup);
      const providerMeta = !isRoutingGroup
        ? providerMetaIndex?.resolve({
            owner: item.owned_by,
            group: rawGroup,
            modelId: item.id,
          })
        : undefined;
      const routingGroupMeta = isRoutingGroup
        ? providerMetaIndex?.resolveGroup?.(item.id)
        : undefined;
      const labelHasUpstreamTail = Boolean(
        item.magpie_label?.includes(" · "),
      );
      const group = isRoutingGroup
        ? t("group.routing")
        : !labelHasUpstreamTail && providerMeta?.name
          ? providerMeta.name
          : rawGroup;
      const ownerIcon = !isRoutingGroup ? providerMeta?.icon : undefined;
      const displayName =
        item.display_name?.trim() ||
        (isRoutingGroup ? routingGroupMeta?.name : undefined);
      const supportsThinking =
        typeof item.reasoning === "boolean"
          ? item.reasoning
          : reasoningLevels !== undefined
            ? true
            : /claude|o1|o3|o4|reason/i.test(item.id)
              ? true
              : undefined;

      const description =
        item.description?.trim() ||
        (isRoutingGroup ? routingGroupMeta?.note : undefined);
      // Native CLI bridges run the vendor CLI's own tool loop; the caller's tools are never
      // passed through, so do not advertise caller-tool support to pickers or sessions.
      const nativeCli =
        typeof item.owned_by === "string" && item.owned_by.trim().startsWith("native-");
      return {
        id: item.id,
        name: displayName || item.name || item.id,
        ...(displayName ? { displayName } : {}),
        ...(description ? { description } : {}),
        ...(item.owned_by ? { owner: item.owned_by } : {}),
        ...(ownerIcon ? { ownerIcon } : {}),
        ...(group ? { group } : {}),
        provider: MAGPIE_PROVIDER_ID,
        api: protocol,
        ...(typeof ctxWin === "number" ? { contextWindow: ctxWin } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(supportsThinking !== undefined ? { supportsThinking } : {}),
        supportsTools: nativeCli
          ? false
          : typeof item.tool_call === "boolean"
            ? item.tool_call
            : true,
        ...(inputModalities ? { inputModalities } : {}),
        ...(reasoningLevels ? { reasoningLevels } : {}),
        ...(nativeCli ? { cliBridge: true } : {}),
        ...(hasPricing
          ? {
              pricing: {
                ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
                ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
              },
              cost: {
                ...(inputPerMTok !== undefined ? { input: inputPerMTok } : {}),
                ...(outputPerMTok !== undefined ? { output: outputPerMTok } : {}),
                ...(cacheReadPerMTok !== undefined
                  ? { cacheRead: cacheReadPerMTok }
                  : {}),
                ...(cacheWritePerMTok !== undefined
                  ? { cacheWrite: cacheWritePerMTok }
                  : {}),
              },
            }
          : {}),
      };
    });

  // Order Magpie's own routing groups ahead of raw channel models inside the plugin
  // so generic base-layer pickers need zero provider-specific sorting rules.
  const routingModels = mapped.filter((m) => isMagpieRoutingTag(m.group));
  const directModels = mapped.filter((m) => !isMagpieRoutingTag(m.group));
  return [...routingModels, ...directModels];
}

export function createModelsMagpiePlugin(
  options: ModelsMagpiePluginOptions = {},
): PluginManifest<typeof magpieSettingsSchema> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const probePorts = options.probePorts ?? DEFAULT_MAGPIE_PROBE_PORTS;
  const probeTimeoutMs = options.probeTimeoutMs ?? 350;
  const configDir = options.configDir ?? defaultMagpieConfigDir();
  const routeLogDelayMs = options.routeLogDelayMs ?? 600;
  const quotaFetcher =
    options.quotaFetcher ??
    ((providerKey: string, opts?: { readonly modelId?: string }) =>
      fetchMagpieQuotaViaCli(providerKey, opts));
  const quotaCacheTtlMs = options.quotaCacheTtlMs ?? 5 * 60_000;
  const quotaColdWaitMs = options.quotaColdWaitMs ?? 150;
  const resolveEffectiveUserAgent = (): string =>
    options.userAgent?.trim() || resolveMiraMagpieUserAgent();
  return definePlugin({
    id: "models-magpie",
    name: en.name,
    description: en.description,
    version: "0.2.0",
    author: "Mira",
    builtin: false,
    extensionPoints: [MODEL_PROVIDER_EXTENSION_POINT, STATUS_CONTRIBUTION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": zhCN },
    api: "^1.1",
    requires: ["secrets"],
    provides: ["models.magpie.status"],
    essential: false,
    settings: magpieSettingsSchema,
    async apply(ctx) {
      const secrets = ctx.service<SecretLookupService>("secrets");
      const modelSvc = ctx.tryService<ModelServiceLike>("models");

      // If models-pi already imported a `magpie` provider,
      // yield without duplicate registration and annotate status.
      if (modelSvc?.hasRuntimeProvider?.(MAGPIE_PROVIDER_ID)) {
        const status: MagpiePluginStatus = {
          yieldedToPi: true,
          statusCode: "yielded_to_runtime",
          get message() {
            return ctx.t("status.yieldedToRuntime");
          },
          setupHint: MAGPIE_KEY_SETUP_HINT,
        };
        ctx.provide("models.magpie.status", status);
        return;
      }

      let currentConfig = ctx.config;
      let detectedBaseUrl = currentConfig.baseUrl
        ? normalizeBaseUrl(currentConfig.baseUrl)
        : await discoverLocalMagpie(
            configDir,
            probePorts,
            fetchImpl,
            probeTimeoutMs,
            resolveEffectiveUserAgent(),
          );

      const status: MagpiePluginStatus = {
        yieldedToPi: false,
        ...(detectedBaseUrl ? { detectedBaseUrl } : {}),
        setupHint: MAGPIE_KEY_SETUP_HINT,
      };
      ctx.provide("models.magpie.status", status);

      let unsubContribution: Unsubscribe | undefined;
      let unsubStatusContribution: Unsubscribe | undefined;
      const unsubEvents: Unsubscribe[] = [];

      // Track TTFT, plugin-private upstream route attribution, and per-session alerts
      const turnPromptStartedAt = new Map<string, number>();
      const lastTtftBySession = new Map<string, { readonly modelId: string; readonly ms: number }>();
      const lastServedBySession = new Map<string, { readonly modelId: string; readonly servedId: string }>();
      const lastResponseIdBySession = new Map<string, string>();
      const lastAlertBySession = new Map<
        string,
        {
          readonly modelId: string;
          readonly route: Parameters<typeof extractRouteAlerts>[0];
          readonly key: string;
        }
      >();
      const shownAlertKeys = new Set<string>();
      const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
      const quotaCache = new Map<
        string,
        { readonly at: number; readonly report: ModelUsageReport | null }
      >();
      const quotaInflight = new Map<string, Promise<ModelUsageReport | null>>();
      const quotaWaitingSessions = new Map<string, Set<string>>();
      let disposed = false;

      const getSessions = () => ctx.tryService<SessionLookupService>("sessions");
      const getStatus = () =>
        ctx.tryService<{
          scheduleEmit?(sessionId: string): void;
        }>("status");

      const syncRouteFromLog = (sessionId: string) => {
        const sess = getSessions()?.getSession?.(sessionId);
        if (!sess?.model || sess.model.provider !== MAGPIE_PROVIDER_ID) return;
        const currentModelId = sess.model.id;
        const route = readLastMagpieRoute(configDir, {
          sessionId: sess.runtimeSessionId ?? sessionId,
          responseId: lastResponseIdBySession.get(sessionId),
          modelId: currentModelId,
        });
        if (!route) return;

        const served = extractServedModelFromRoute(route);
        if (served) {
          lastServedBySession.set(sessionId, {
            modelId: currentModelId,
            servedId: served,
          });
        }

        if (route.status !== 499 && typeof route.ttft === "number" && route.ttft >= 0) {
          lastTtftBySession.set(sessionId, {
            modelId: currentModelId,
            ms: route.ttft,
          });
        }

        const alerts = extractRouteAlerts(route);
        if (alerts.length > 0) {
          const unseen = alerts.filter((a) => !shownAlertKeys.has(`${sessionId}|${a.key}`));
          for (const a of unseen) {
            shownAlertKeys.add(`${sessionId}|${a.key}`);
          }
          const latest = unseen[unseen.length - 1] ?? alerts[alerts.length - 1];
          if (latest) {
            lastAlertBySession.set(sessionId, {
              modelId: currentModelId,
              route,
              key: latest.key,
            });
          }
        } else {
          lastAlertBySession.delete(sessionId);
        }

        modelSvc?.invalidateUsageCache?.(MAGPIE_PROVIDER_ID);
        getStatus()?.scheduleEmit?.(sessionId);
      };

      unsubEvents.push(
        ctx.on<{ sessionId?: string }>("session.user_prompt", (ev) => {
          if (ev?.sessionId) {
            turnPromptStartedAt.set(ev.sessionId, Date.now());
            lastResponseIdBySession.delete(ev.sessionId);
          }
        }),
      );
      unsubEvents.push(
        ctx.on<{
          sessionId?: string;
          event?: { type?: string; responseId?: string; servedModel?: string; via?: string };
        }>("session.event", (ev) => {
          if (!ev?.sessionId || !ev.event) return;
          if (ev.event.type === "model.resolved") {
            if (ev.event.responseId) {
              lastResponseIdBySession.set(ev.sessionId, ev.event.responseId);
            }
            const sess = getSessions()?.getSession?.(ev.sessionId);
            const currentModelId = sess?.model?.id;
            const served = ev.event.servedModel?.trim();
            if (
              sess?.model?.provider === MAGPIE_PROVIDER_ID &&
              currentModelId &&
              served &&
              served !== currentModelId &&
              (!ev.event.via || ev.event.via === currentModelId)
            ) {
              lastServedBySession.set(ev.sessionId, {
                modelId: currentModelId,
                servedId: served,
              });
              modelSvc?.invalidateUsageCache?.(MAGPIE_PROVIDER_ID);
              getStatus()?.scheduleEmit?.(ev.sessionId);
            }
            return;
          }
          if (
            ev.event.type === "text.delta" ||
            ev.event.type === "thinking.delta"
          ) {
            const started = turnPromptStartedAt.get(ev.sessionId);
            if (started !== undefined) {
              const sess = getSessions()?.getSession?.(ev.sessionId);
              const modelId = sess?.model?.id ?? "";
              lastTtftBySession.set(ev.sessionId, {
                modelId,
                ms: Math.max(0, Date.now() - started),
              });
              turnPromptStartedAt.delete(ev.sessionId);
            }
            return;
          }
          if (ev.event.type === "turn.end") {
            const sid = ev.sessionId;
            const timer = setTimeout(() => {
              pendingTimers.delete(timer);
              syncRouteFromLog(sid);
            }, routeLogDelayMs);
            timer.unref?.();
            pendingTimers.add(timer);
          }
        }),
      );

      const startQuotaFetch = (
        cacheKey: string,
        providerKey: string,
        modelId: string | undefined,
        sessionId: string | undefined,
      ): Promise<ModelUsageReport | null> => {
        if (sessionId) {
          let waiters = quotaWaitingSessions.get(cacheKey);
          if (!waiters) {
            waiters = new Set();
            quotaWaitingSessions.set(cacheKey, waiters);
          }
          waiters.add(sessionId);
        }
        const existing = quotaInflight.get(cacheKey);
        if (existing) return existing;

        const promise = Promise.resolve(quotaFetcher(providerKey, { modelId }))
          .then((res) => res ?? null)
          .catch(() => null)
          .then((report) => {
            quotaInflight.delete(cacheKey);
            if (disposed) return report;
            quotaCache.set(cacheKey, { at: Date.now(), report });
            const waiters = quotaWaitingSessions.get(cacheKey);
            quotaWaitingSessions.delete(cacheKey);
            if (report && waiters && waiters.size > 0) {
              modelSvc?.invalidateUsageCache?.(MAGPIE_PROVIDER_ID);
              const statusSvc = getStatus();
              for (const sid of waiters) {
                statusSvc?.scheduleEmit?.(sid);
              }
            }
            return report;
          });
        quotaInflight.set(cacheKey, promise);
        return promise;
      };

      const resolveActiveServedId = (
        sessionId: string | undefined,
        currentModelId: string | undefined,
        explicitServedId?: string,
      ): string | undefined => {
        // Align quota/telemetry attribution with bubble "servedModel":
        // explicit servedModelId and session.servedModel take precedence;
        // plugin-private lastServedBySession is only a fallback when absent.
        const explicit = explicitServedId?.trim() || undefined;
        if (explicit) return explicit;
        const sess = sessionId ? getSessions()?.getSession?.(sessionId) : undefined;
        const persistedServed =
          sess?.servedModel?.id &&
          (!currentModelId ||
            !sess.servedModel.via ||
            sess.servedModel.via === currentModelId)
            ? sess.servedModel.id.trim() || undefined
            : undefined;
        if (persistedServed) return persistedServed;
        const trackedServed = sessionId
          ? lastServedBySession.get(sessionId)
          : undefined;
        return trackedServed &&
          currentModelId &&
          trackedServed.modelId === currentModelId
          ? trackedServed.servedId
          : undefined;
      };

      const statusContributor: StatusItemContributor = {
        id: "magpie.telemetry",
        provide: async (statusCtx): Promise<StatusItem | null> => {
          const sess = getSessions()?.getSession?.(statusCtx.sessionId);
          if (sess?.model && sess.model.provider !== MAGPIE_PROVIDER_ID) {
            return null;
          }
          const currentModelId = sess?.model?.id;
          const activeServedId = resolveActiveServedId(
            statusCtx.sessionId,
            currentModelId,
          );

          const ttftEntry = lastTtftBySession.get(statusCtx.sessionId);
          const ttftMs =
            ttftEntry && (!currentModelId || !ttftEntry.modelId || ttftEntry.modelId === currentModelId)
              ? ttftEntry.ms
              : undefined;

          const alertEntry = lastAlertBySession.get(statusCtx.sessionId);
          const alertText =
            alertEntry && (!currentModelId || alertEntry.modelId === currentModelId)
              ? (() => {
                  const localizedAlerts = extractRouteAlerts(alertEntry.route, ctx.t);
                  return (
                    localizedAlerts.find((a) => a.key === alertEntry.key)?.text ??
                    localizedAlerts[localizedAlerts.length - 1]?.text
                  );
                })()
              : undefined;

          const parts: string[] = [];
          if (ttftMs !== undefined) {
            parts.push(
              ttftMs >= 1000
                ? `${(ttftMs / 1000).toFixed(1)}s`
                : `${Math.round(ttftMs)}ms`,
            );
          }
          if (parts.length === 0) return null;

          const slowTtft = ttftMs !== undefined && ttftMs >= SLOW_TTFT_MS;
          const tone: StatusItem["tone"] =
            slowTtft || alertText ? "warning" : "default";

          return {
            id: "magpie.telemetry",
            group: "right",
            priority: 48,
            icon: "activity",
            tone,
            text: parts.join(" · "),
            tooltip: [
              ctx.t("status.tooltipTitle"),
              activeServedId
                ? ctx.t("status.tooltipServed", { servedId: activeServedId })
                : null,
              ttftMs !== undefined
                ? ctx.t("status.tooltipTtft", { ms: Math.round(ttftMs) })
                : null,
              alertText ? alertText : null,
            ]
              .filter(Boolean)
              .join(" · "),
          };
        },
      };
      unsubStatusContribution = ctx.contribute(
        STATUS_CONTRIBUTION_POINT,
        statusContributor,
      );

      const resolveBaseUrl = async (): Promise<string> => {
        if (currentConfig.baseUrl) {
          return normalizeBaseUrl(currentConfig.baseUrl);
        }
        if (detectedBaseUrl) {
          return detectedBaseUrl;
        }
        const probed = await discoverLocalMagpie(
          configDir,
          probePorts,
          fetchImpl,
          probeTimeoutMs,
          resolveEffectiveUserAgent(),
        );
        if (probed) {
          detectedBaseUrl = probed;
          return probed;
        }
        return "";
      };

      const register = () => {
        unsubContribution?.();
        const effectiveBaseUrl = currentConfig.baseUrl
          ? normalizeBaseUrl(currentConfig.baseUrl)
          : (detectedBaseUrl ?? "");
        const secretId = currentConfig.secretId || MAGPIE_SECRET_ID;
        const apiOverride = currentConfig.apiOverride || "";

        const provider: ModelProvider = {
          id: MAGPIE_PROVIDER_ID,
          label: "Magpie Gateway",
          api: apiOverride || "openai-completions",
          baseUrl: effectiveBaseUrl || "http://127.0.0.1:3425/v1",
          source: "plugin",
          sourceLabel: "Magpie",
          readOnly: false,
          requiresApiKey: false,
          sessionAffinity: true,
          apiKey: () => secrets.get(`secret://${secretId}`),
          headers: async () => ({
            "User-Agent": resolveEffectiveUserAgent(),
          }),
          listModels: async () => {
            const [baseUrl, key] = await Promise.all([
              resolveBaseUrl(),
              secrets.get(`secret://${secretId}`),
            ]);
            return fetchMagpieModels(
              baseUrl,
              key,
              apiOverride,
              fetchImpl,
              resolveEffectiveUserAgent(),
              configDir,
              ctx.t,
            );
          },
          resolveModelTarget: (modelId: string) => {
            if (!modelId.startsWith("group/") && !modelId.startsWith("auto/")) {
              return undefined;
            }
            // Primary source: Magpie routing config (providers.json / settings.json / routing/*.json).
            const configured = resolveMagpieGroupTargetFromConfig(configDir, modelId);
            if (configured) {
              return configured;
            }
            // Secondary fallback: recent routing telemetry log when config is unavailable.
            const route = readLastMagpieRoute(configDir, {
              modelId,
              maxAgeMs: 24 * 60 * 60 * 1000,
            });
            if (route) {
              const served = extractServedModelFromRoute(route);
              if (served) return served;
            }
            return undefined;
          },
          resolveModelCandidates: (modelId: string) => {
            if (!modelId.startsWith("group/") && !modelId.startsWith("auto/")) {
              return undefined;
            }
            return resolveMagpieGroupCandidatesFromConfig(configDir, modelId);
          },
          test: async (): Promise<ModelProviderTestResult> => {
            try {
              const [baseUrl, key] = await Promise.all([
                resolveBaseUrl(),
                secrets.get(`secret://${secretId}`),
              ]);
              await fetchMagpieModels(
                baseUrl,
                key,
                apiOverride,
                fetchImpl,
                resolveEffectiveUserAgent(),
                configDir,
                ctx.t,
              );
              return { ok: true };
            } catch (err) {
              return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          },
          getUsage: async (usageCtx) => {
            const sess = usageCtx.sessionId
              ? getSessions()?.getSession?.(usageCtx.sessionId)
              : undefined;
            const currentModelId = usageCtx.modelId ?? sess?.model?.id;
            const isGroupModel = Boolean(
              currentModelId &&
                (currentModelId.startsWith("group/") ||
                  currentModelId.startsWith("auto/")),
            );
            const activeServedId = resolveActiveServedId(
              usageCtx.sessionId,
              currentModelId,
              usageCtx.servedModelId,
            );
            // Quota attribution strictly follows the actual answering upstream.
            // Never pull an unrelated account's quota before a routing group answers.
            const targetModel = isGroupModel
              ? activeServedId
              : (activeServedId ?? currentModelId);
            const providerKey = quotaKeyFromModel(targetModel);
            if (!providerKey) return null;

            const cacheKey = `${providerKey}|${targetModel ?? ""}`;
            const now = Date.now();
            const cached = quotaCache.get(cacheKey);

            if (usageCtx.forceRefresh) {
              quotaCache.delete(cacheKey);
              return startQuotaFetch(
                cacheKey,
                providerKey,
                targetModel,
                usageCtx.sessionId,
              );
            }

            if (cached && now - cached.at < quotaCacheTtlMs) {
              return cached.report;
            }

            const inflight = startQuotaFetch(
              cacheKey,
              providerKey,
              targetModel,
              usageCtx.sessionId,
            );
            if (cached) {
              // Return stale value immediately while refreshing in the background.
              return cached.report;
            }

            // On cold cache, wait briefly so fast responders return immediately,
            // otherwise fail-open and push via status.scheduleEmit once ready.
            if (quotaColdWaitMs <= 0) return null;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race<ModelUsageReport | null>([
                inflight,
                new Promise<null>((resolve) => {
                  timer = setTimeout(() => resolve(null), quotaColdWaitMs);
                  timer.unref?.();
                }),
              ]);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          },
        };

        unsubContribution = ctx.contribute(
          MODEL_PROVIDER_EXTENSION_POINT,
          provider,
        );
      };

      register();

      ctx.onConfig((nextCfg) => {
        currentConfig = nextCfg;
        if (nextCfg.baseUrl) {
          detectedBaseUrl = normalizeBaseUrl(nextCfg.baseUrl);
        }
        register();
      });

      ctx.onDispose(() => {
        disposed = true;
        quotaCache.clear();
        quotaInflight.clear();
        quotaWaitingSessions.clear();
        unsubContribution?.();
        unsubContribution = undefined;
        unsubStatusContribution?.();
        unsubStatusContribution = undefined;
        for (const t of pendingTimers) {
          clearTimeout(t);
        }
        pendingTimers.clear();
        for (const u of unsubEvents.splice(0)) {
          u();
        }
      });
    },
  });
}

export const modelsMagpiePlugin = createModelsMagpiePlugin();

export default modelsMagpiePlugin;
