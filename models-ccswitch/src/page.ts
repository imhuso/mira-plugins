import type {
  PluginActionResult,
  PluginPageContribution,
  PluginViewDocument,
  UiLanguage,
} from "@mira/ui-api";
import type {
  CcSwitchDiscoverResult,
  CcSwitchImportOptions,
  CcSwitchImportResult,
} from "./ccswitch-import.ts";

export interface PageDeps {
  discover(): Promise<CcSwitchDiscoverResult>;
  importProviders(options?: CcSwitchImportOptions): Promise<CcSwitchImportResult>;
  language(): UiLanguage;
}

export function createPage(deps: PageDeps): PluginPageContribution {
  const say = (zh: string, en: string) => (deps.language() === "zh" ? zh : en);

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
        label: say("重新读取", "Reload"),
        icon: "refresh-cw",
        variant: "ghost" as const,
      };
      const base = {
        title: "CC Switch",
        subtitle: say("从本机导入模型服务", "Import model services from this computer"),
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
              message: say(
                "无法读取 CC Switch 的配置，请确认它能正常打开后重试。",
                "CC Switch settings could not be read. Check that it opens normally, then try again.",
              ),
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
                ? say("没有可导入的服务", "Nothing to import")
                : say("没有找到 CC Switch", "CC Switch was not found"),
              description: result.found
                ? say("请先在 CC Switch 中添加服务。", "Add a service in CC Switch first.")
                : say(
                    "请先在运行 Mira 的电脑上安装并配置 CC Switch。",
                    "Install and set up CC Switch on the computer that runs Mira.",
                  ),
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
                  label: say("导入全部", "Import all"),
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
                  ? [{ label: say("已导入", "Imported"), tone: "success" as const }]
                  : []),
                ...(p.hasApiKey
                  ? []
                  : [{ label: say("没有密钥", "No key"), tone: "warning" as const }]),
              ],
              actions: p.alreadyImported
                ? []
                : [{ id: "import", label: say("导入", "Import"), payload: { key: p.key } }],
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
          message: say(
            `已导入 ${done} 个，${failed} 个未能导入，请检查该服务的地址和密钥。`,
            `Imported ${done}; ${failed} could not be imported. Check their address and key.`,
          ),
        };
      }
      return {
        ok: true,
        refresh: true,
        tone: "success",
        message: say(`已导入 ${done} 个服务`, `Imported ${done} service(s)`),
      };
    },
  };
}
