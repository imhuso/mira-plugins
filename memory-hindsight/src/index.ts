import pluginReadme from "../README.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  MEMORY_PROVIDER_EXTENSION_POINT,
  type Memory,
  type MemoryMentalModel,
  type MemoryProvider,
  type MemoryRetainItem,
  type MemoryScope,
} from "@mira/memory-api";
import { z } from "zod";

export const DEFAULT_HINDSIGHT_API_URL = "http://localhost:8888";

export const memoryHindsightSettingsSchema = z.object({
  apiUrl: z
    .string()
    .default(DEFAULT_HINDSIGHT_API_URL)
    .describe("Hindsight HTTP API base URL (overridden by Mira memory.hindsight.apiUrl config)"),
});

export type MemoryHindsightSettings = z.output<
  typeof memoryHindsightSettingsSchema
>;

export interface MemoryHindsightConfigReader {
  getProviderOption?(
    providerId: string,
    key: string,
    cwd?: string,
  ): string | undefined;
}

type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string;

const defaultT: Translate = (key) =>
  (en.messages as Readonly<Record<string, string>>)[key] ?? key;

export interface MemoryHindsightPluginOptions {
  readonly apiUrl?: string;
  readonly getApiUrl?: (scope?: MemoryScope) => string;
  readonly fetchImpl?: typeof fetch;
  readonly t?: Translate;
}

/**
 * Bank name mapping compatible with OMP:
 * - project scope -> `omp-<projectRootName>` (e.g. `omp-mira`)
 * - global scope  -> `omp-global`
 */
export function hindsightBankId(scope: MemoryScope): string {
  if (scope.kind === "global") {
    return "omp-global";
  }
  const cleanKey = scope.key.trim() || "default";
  return `omp-${cleanKey}`;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "") || DEFAULT_HINDSIGHT_API_URL;
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.trim().slice(0, 300);
  } catch {
    return "";
  }
}

export function createMemoryHindsightProvider(
  options: MemoryHindsightPluginOptions = {},
): MemoryProvider {
  const fetchFn = options.fetchImpl ?? fetch;
  const t = options.t ?? defaultT;
  const resolveBaseUrl = (scope?: MemoryScope): string =>
    normalizeBaseUrl(
      options.getApiUrl?.(scope) ?? options.apiUrl ?? DEFAULT_HINDSIGHT_API_URL,
    );

  const requestJson = async <T>(
    urlPath: string,
    init: RequestInit & {
      readonly scope?: MemoryScope;
      readonly signal?: AbortSignal;
      readonly allowNotFound?: boolean;
    },
  ): Promise<T | null> => {
    const { allowNotFound, scope, ...fetchInit } = init;
    const url = `${resolveBaseUrl(scope)}${urlPath}`;
    const timeoutSignal = AbortSignal.timeout(30_000);
    const signal = fetchInit.signal
      ? AbortSignal.any([fetchInit.signal, timeoutSignal])
      : timeoutSignal;
    const res = await fetchFn(url, {
      ...fetchInit,
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(fetchInit.headers ?? {}),
      },
    });
    if (res.status === 404 && allowNotFound) {
      return null;
    }
    if (!res.ok) {
      const detail = await readErrorBody(res);
      throw new Error(
        `Hindsight ${fetchInit.method ?? "GET"} ${urlPath} failed (${res.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    return (await res.json()) as T;
  };

  return {
    id: "hindsight",
    label: "Hindsight",
    get description() {
      return t("provider.description");
    },
    capabilities: {
      recall: true,
      reflect: true,
      mentalModels: true,
      dedupe: true,
    },
    options: [
      {
        key: "apiUrl",
        type: "url",
        label: { zh: "服务地址", en: "Server URL" },
        description: {
          zh: "Hindsight HTTP API 的基础地址。",
          en: "Base URL of the Hindsight HTTP API.",
        },
        default: DEFAULT_HINDSIGHT_API_URL,
      },
    ],
    defaults: {
      scoping: "per-project",
      retainEveryNTurns: 5,
      recallTimeoutMs: 60000,
    },

    bankName(scope: MemoryScope): string {
      return scope.kind === "global" ? "global" : scope.key.trim() || "project";
    },

    async retain(
      scope: MemoryScope,
      items: readonly MemoryRetainItem[],
      opts?: { readonly signal?: AbortSignal },
    ): Promise<void> {
      const nowIso = new Date().toISOString();
      const valid = items
        .map((i) => ({
          content: i.content.trim(),
          timestamp: nowIso,
          ...(i.context?.trim() ? { context: i.context.trim() } : {}),
        }))
        .filter((i) => i.content.length > 0);
      if (valid.length === 0) {
        return;
      }
      const bank = encodeURIComponent(hindsightBankId(scope));
      await requestJson(`/v1/default/banks/${bank}/memories`, {
        scope,
        method: "POST",
        body: JSON.stringify({ items: valid, async: false }),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    },

    async recall(
      scope: MemoryScope,
      query: string,
      opts: { readonly limit: number; readonly signal: AbortSignal },
    ): Promise<readonly Memory[]> {
      const bank = encodeURIComponent(hindsightBankId(scope));
      const data = await requestJson<{
        readonly results?: readonly {
          readonly id?: string;
          readonly text?: string;
          readonly context?: string | null;
          readonly occurred_start?: string | null;
          readonly mentioned_at?: string | null;
        }[];
      }>(`/v1/default/banks/${bank}/memories/recall`, {
        scope,
        method: "POST",
        body: JSON.stringify({
          query,
          budget: "mid",
          prefer_observations: true,
          max_tokens: 4096,
          query_timestamp: new Date().toISOString(),
        }),
        signal: opts.signal,
        allowNotFound: true,
      });

      const results = Array.isArray(data?.results) ? data.results : [];
      const limit = opts.limit > 0 ? opts.limit : results.length;
      return results
        .filter((r) => typeof r.text === "string" && r.text.trim().length > 0)
        .slice(0, limit)
        .map((r) => ({
          id: String(r.id ?? ""),
          content: r.text!.trim(),
          ...(typeof r.context === "string" && r.context.trim().length > 0
            ? { context: r.context.trim() }
            : {}),
          createdAt: String(r.occurred_start ?? r.mentioned_at ?? ""),
        }));
    },

    async reflect(
      scope: MemoryScope,
      question: string,
      opts: { readonly signal: AbortSignal },
    ): Promise<string> {
      const bank = encodeURIComponent(hindsightBankId(scope));
      const data = await requestJson<{ readonly text?: string }>(
        `/v1/default/banks/${bank}/reflect`,
        {
          scope,
          method: "POST",
          body: JSON.stringify({
            query: question,
            budget: "mid",
            max_tokens: 4096,
          }),
          signal: opts.signal,
          allowNotFound: true,
        },
      );
      return typeof data?.text === "string" ? data.text.trim() : "";
    },

    async mentalModels(
      scope: MemoryScope,
      opts: { readonly signal: AbortSignal },
    ): Promise<readonly MemoryMentalModel[]> {
      const bank = encodeURIComponent(hindsightBankId(scope));
      const data = await requestJson<{
        readonly items?: readonly {
          readonly name?: string;
          readonly content?: string | null;
          readonly reflect_response?: { readonly text?: string | null } | null;
        }[];
      }>(`/v1/default/banks/${bank}/mental-models?detail=full&limit=50`, {
        scope,
        method: "GET",
        signal: opts.signal,
        allowNotFound: true,
      });

      const items = Array.isArray(data?.items) ? data.items : [];
      return items
        .map((m) => {
          const name = typeof m.name === "string" ? m.name.trim() : "";
          const body =
            typeof m.content === "string" && m.content.trim().length > 0
              ? m.content.trim()
              : typeof m.reflect_response?.text === "string"
                ? m.reflect_response.text.trim()
                : "";
          return { name, body };
        })
        .filter((m) => m.name.length > 0 && m.body.length > 0);
    },

    async list(
      scope: MemoryScope,
      opts: {
        readonly offset: number;
        readonly limit: number;
        readonly signal?: AbortSignal;
      },
    ): Promise<readonly Memory[]> {
      const bank = encodeURIComponent(hindsightBankId(scope));
      const limit = Math.max(1, opts.limit || 50);
      const offset = Math.max(0, opts.offset || 0);
      const data = await requestJson<{
        readonly items?: readonly {
          readonly id?: string;
          readonly text?: string;
          readonly context?: string | null;
          readonly date?: string | null;
          readonly occurred_start?: string | null;
          readonly mentioned_at?: string | null;
          readonly created_at?: string | null;
        }[];
      }>(
        `/v1/default/banks/${bank}/memories/list?limit=${limit}&offset=${offset}`,
        {
          scope,
          method: "GET",
          allowNotFound: true,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );

      const items = Array.isArray(data?.items) ? data.items : [];
      return items
        .filter((i) => typeof i.text === "string" && i.text.trim().length > 0)
        .map((i) => ({
          id: String(i.id ?? ""),
          content: i.text!.trim(),
          ...(typeof i.context === "string" && i.context.trim().length > 0
            ? { context: i.context.trim() }
            : {}),
          createdAt: String(
            i.occurred_start ?? i.date ?? i.mentioned_at ?? i.created_at ?? "",
          ),
        }));
    },

    async forget(
      scope: MemoryScope,
      id: string,
      opts?: { readonly signal?: AbortSignal },
    ): Promise<void> {
      const bank = encodeURIComponent(hindsightBankId(scope));
      const memId = encodeURIComponent(id);
      await requestJson(`/v1/default/banks/${bank}/memories/${memId}`, {
        scope,
        method: "PATCH",
        body: JSON.stringify({
          state: "invalidated",
          reason: "forgotten via Mira",
        }),
        allowNotFound: true,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    },
  };
}

export function createMemoryHindsightPlugin(
  options: MemoryHindsightPluginOptions = {},
): PluginManifest<typeof memoryHindsightSettingsSchema> {
  return definePlugin({
    id: "memory-hindsight",
    name: en.name,
    description: en.description,
    version: "0.2.0",
    author: "Mira",
    builtin: false,
    recommended: true,
    extensionPoints: [MEMORY_PROVIDER_EXTENSION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": zhCN },
    api: "^1.1",
    essential: false,
    settings: memoryHindsightSettingsSchema,
    apply(ctx) {
      let settings: MemoryHindsightSettings = ctx.config;
      ctx.onConfig((next) => {
        settings = next;
      });
      const provider = createMemoryHindsightProvider({
        ...options,
        t: options.t ?? ctx.t,
        getApiUrl: (scope?: MemoryScope) => {
          if (options.getApiUrl) return options.getApiUrl(scope);
          if (options.apiUrl) return options.apiUrl;
          const memCfgSvc =
            ctx.tryService<MemoryHindsightConfigReader>("memory");
          const cwd = scope?.kind === "project" ? scope.rootPath : undefined;
          const fromCore = memCfgSvc?.getProviderOption?.(
            "hindsight",
            "apiUrl",
            cwd,
          );
          return fromCore || settings.apiUrl || DEFAULT_HINDSIGHT_API_URL;
        },
      });
      ctx.contribute(MEMORY_PROVIDER_EXTENSION_POINT, provider);
    },
  });
}

export const memoryHindsightPlugin: PluginManifest<
  typeof memoryHindsightSettingsSchema
> = createMemoryHindsightPlugin();

export default memoryHindsightPlugin;
