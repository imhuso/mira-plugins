import pluginReadme from "../README.md" with { type: "text" };
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  SECRETARY_CONTRIBUTION_POINT,
  type SecretaryContribution,
} from "@mira/ui-api";

export const SECRETARY_PLUGIN_ID = "secretary";

export function createSecretaryPlugin(): PluginManifest {
  return definePlugin({
    id: SECRETARY_PLUGIN_ID,
    name: "秘书 / Secretary",
    description:
      "可选的跨项目统筹助手：巡检会话进度、按授权派发任务并回传结果，关闭或卸载不删除历史对话与设置。 / Optional cross-project assistant that tracks sessions, dispatches approved tasks, and reports back without losing history or settings when disabled or removed.",
    version: "0.1.0",
    author: "Mira",
    builtin: false,
    essential: false,
    api: "^1",
    extensionPoints: [SECRETARY_CONTRIBUTION_POINT],
    readme: pluginReadme,
    apply(ctx) {
      const contribution: SecretaryContribution = { id: SECRETARY_PLUGIN_ID };
      ctx.contribute(SECRETARY_CONTRIBUTION_POINT, contribution);
    },
  });
}

export const secretaryPlugin: PluginManifest = createSecretaryPlugin();
export default secretaryPlugin;
