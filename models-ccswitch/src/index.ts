import pluginReadme from "../README.md" with { type: "text" };
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  MODEL_PROVIDER_REFRESH_HOOK_POINT,
  type ModelInfo,
  type ModelProviderRefreshHook,
} from "@mira/model-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type CommandDefinition,
  type UiLanguage,
} from "@mira/ui-api";
import {
  type CcSwitchDiscoverResult,
  type CcSwitchImportOptions,
  type CcSwitchImportResult,
  type CcSwitchModelServiceLike,
  computeCcSwitchProviderSyncPatch,
  discoverCcSwitchProviders,
  importCcSwitchProviders,
} from "./ccswitch-import.ts";
import { createPage } from "./page.ts";

export const MODELS_CCSWITCH_PLUGIN_ID = "models-ccswitch";

export interface ModelsCcSwitchPluginOptions {
  readonly dbPath?: string;
  readonly homeDir?: string;
  readonly claudeCliPath?: string;
}

interface StoredProvider {
  readonly id: string;
  readonly label?: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly key?: string;
  readonly models?: readonly ModelInfo[];
}

interface ConfigStoreLike {
  read(): { readonly models?: { readonly providers?: readonly StoredProvider[] } };
}

interface SecretsLike {
  get(idOrRef: string): Promise<string | undefined>;
}

interface AppLike {
  uiLanguage(): UiLanguage;
}

export function createModelsCcSwitchPlugin(
  options: ModelsCcSwitchPluginOptions = {},
): PluginManifest {
  return definePlugin({
    id: MODELS_CCSWITCH_PLUGIN_ID,
    name: "CC Switch 导入",
    description: "从本机 CC Switch 导入模型服务，并在刷新时同步地址、密钥与模型。",
    version: "0.1.0",
    author: "Mira",
    builtin: false,
    api: "^1",
    requires: ["app", "models", "secrets", "mira.config.store"],
    extensionPoints: [
      MODEL_PROVIDER_REFRESH_HOOK_POINT,
      COMMAND_CONTRIBUTION_POINT,
      UI_PAGE_CONTRIBUTION_POINT,
    ],
    readme: pluginReadme,
    apply(ctx) {
      const app = ctx
        .service<{ forPlugin(id: string): AppLike }>("app")
        .forPlugin(MODELS_CCSWITCH_PLUGIN_ID);
      const models = ctx.service<CcSwitchModelServiceLike>("models");
      const secrets = ctx.service<SecretsLike>("secrets");
      const configStore = ctx.service<ConfigStoreLike>("mira.config.store");

      const discover = async (dbPath?: string): Promise<CcSwitchDiscoverResult> => {
        const existing = await models.listProviders();
        return discoverCcSwitchProviders({
          ...options,
          ...(dbPath ? { dbPath } : {}),
          existingProviderIds: new Set(existing.map((p) => p.id)),
        });
      };
      const importProviders = (
        input: CcSwitchImportOptions = {},
      ): Promise<CcSwitchImportResult> =>
        importCcSwitchProviders(models, { ...options, ...input });

      const refreshHook: ModelProviderRefreshHook = {
        id: MODELS_CCSWITCH_PLUGIN_ID,
        async beforeRefresh(providerId) {
          if (!providerId.startsWith("ccswitch-")) return;
          const stored = configStore.read().models?.providers?.find((p) => p.id === providerId);
          if (!stored) return;
          const currentApiKey = await secrets.get(stored.key ?? stored.id).catch(() => undefined);
          const patch = computeCcSwitchProviderSyncPatch({
            ...options,
            providerId,
            currentLabel: stored.label ?? stored.id,
            currentApi: stored.api,
            currentBaseUrl: stored.baseUrl,
            currentApiKey,
            currentModels: stored.models,
          });
          if (!patch?.changed) return;
          const { changed: _changed, ...update } = patch;
          await models.updateManualProvider(update);
        },
      };
      ctx.contribute(MODEL_PROVIDER_REFRESH_HOOK_POINT, refreshHook);

      const pathProperty = {
        type: "string",
        format: "local-path",
        description: "Path to cc-switch.db (defaults to ~/.cc-switch/cc-switch.db)",
      } as const;
      const readPath = (p: Record<string, unknown>) =>
        typeof p.path === "string" && p.path.trim() ? p.path.trim() : undefined;
      const commands: CommandDefinition[] = [
        {
          id: "ccswitch.discover",
          domain: "ccswitch",
          action: "discover",
          kind: "query",
          description: "List model providers that can be imported from the local CC Switch",
          inputSchema: { type: "object", properties: { path: pathProperty } },
          handler: (p) => discover(readPath(p)),
        },
        {
          id: "ccswitch.import",
          domain: "ccswitch",
          action: "import",
          kind: "command",
          description: "Import model providers and their API keys from the local CC Switch",
          inputSchema: {
            type: "object",
            properties: {
              path: pathProperty,
              ids: {
                type: "array",
                items: { type: "string" },
                description: "Provider keys or suggested ids to import (defaults to all)",
              },
              currentOnly: {
                type: "boolean",
                description: "Only import providers currently active in CC Switch",
              },
              overwrite: {
                type: "boolean",
                description: "Update providers that were already imported",
              },
            },
          },
          handler: (p) => {
            const dbPath = readPath(p);
            const ids = Array.isArray(p.ids)
              ? p.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
              : [];
            return importProviders({
              ...(dbPath ? { dbPath } : {}),
              ...(ids.length > 0 ? { ids } : {}),
              ...(typeof p.currentOnly === "boolean" ? { currentOnly: p.currentOnly } : {}),
              ...(typeof p.overwrite === "boolean" ? { overwrite: p.overwrite } : {}),
            });
          },
        },
      ];
      for (const command of commands) ctx.contribute(COMMAND_CONTRIBUTION_POINT, command);
      ctx.contribute(
        UI_PAGE_CONTRIBUTION_POINT,
        createPage({ discover, importProviders, language: () => app.uiLanguage() }),
      );
    },
  });
}

export const modelsCcSwitchPlugin: PluginManifest = createModelsCcSwitchPlugin();
export default modelsCcSwitchPlugin;
