import type {
  PluginActionResult,
  PluginPageContribution,
  PluginViewDocument,
} from "@mira/ui-api";
import type {
  CcSwitchDiscoverResult,
  CcSwitchImportOptions,
  CcSwitchImportResult,
} from "./ccswitch-import.ts";

export interface PageDeps {
  discover(): Promise<CcSwitchDiscoverResult>;
  importProviders(options?: CcSwitchImportOptions): Promise<CcSwitchImportResult>;
  t(key: string, params?: Readonly<Record<string, string | number>>): string;
}

export function createPage(deps: PageDeps): PluginPageContribution {
  const { t } = deps;

  return {
    id: "models-ccswitch.import",
    pluginId: "models-ccswitch",
    slot: "ui.page",
    title: "CC Switch",
    icon: "layers",
    scope: "global",
    async render(): Promise<PluginViewDocument> {
      const refresh = {
        id: "refresh",
        label: t("page.action.reload"),
        icon: "refresh-cw",
        variant: "ghost" as const,
      };
      const base = {
        title: "CC Switch",
        subtitle: t("page.subtitle"),
      };
      let result: CcSwitchDiscoverResult;
      try {
        result = await deps.discover();
      } catch {
        return {
          ...base,
          headerActions: [refresh],
          blocks: [
            {
              type: "notice",
              tone: "warning",
              message: t("page.error.readFailed"),
            },
          ],
        };
      }
      if (result.providers.length === 0) {
        return {
          ...base,
          headerActions: [refresh],
          blocks: [
            {
              type: "empty",
              icon: "layers",
              title: result.found
                ? t("page.empty.noServicesTitle")
                : t("page.empty.notFoundTitle"),
              description: result.found
                ? t("page.empty.noServicesDesc")
                : t("page.empty.notFoundDesc"),
            },
          ],
        };
      }
      const pending = result.providers.some((p) => !p.alreadyImported);
      return {
        ...base,
        headerActions: [
          refresh,
          ...(pending
            ? [
                {
                  id: "import-all",
                  label: t("page.action.importAll"),
                  variant: "primary" as const,
                },
              ]
            : []),
        ],
        blocks: [
          {
            type: "list",
            items: result.providers.map((p) => ({
              id: p.key,
              title: p.suggestedLabel,
              subtitle: p.baseUrl,
              badges: [
                ...(p.alreadyImported
                  ? [{ label: t("page.badge.imported"), tone: "success" as const }]
                  : []),
                ...(p.hasApiKey
                  ? []
                  : [{ label: t("page.badge.noKey"), tone: "warning" as const }]),
              ],
              actions: p.alreadyImported
                ? []
                : [{ id: "import", label: t("page.action.import"), payload: { key: p.key } }],
            })),
          },
        ],
      };
    },
    async onAction(actionId, payload): Promise<PluginActionResult> {
      if (actionId === "refresh") return { ok: true, refresh: true };
      if (actionId !== "import" && actionId !== "import-all") return { ok: false };
      if (actionId === "import" && typeof payload.key !== "string") return { ok: false };
      const result = await deps.importProviders(
        actionId === "import" ? { ids: [payload.key as string] } : {},
      );
      const done = result.imported.length;
      const failed = result.errors.length;
      if (failed > 0) {
        return {
          ok: done > 0,
          refresh: true,
          tone: "warning",
          message: t("page.result.partial", { done, failed }),
        };
      }
      return {
        ok: true,
        refresh: true,
        tone: "success",
        message: t("page.result.success", { done }),
      };
    },
  };
}
