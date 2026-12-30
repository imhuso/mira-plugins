import pluginReadme from "../README.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  SECRETARY_CONTRIBUTION_POINT,
  type SecretaryContribution,
} from "@mira/ui-api";

export const SECRETARY_PLUGIN_ID = "secretary";

export function createSecretaryPlugin(): PluginManifest {
  return definePlugin({
    id: SECRETARY_PLUGIN_ID,
    name: en.name,
    description: en.description,
    version: "0.2.0",
    author: "Mira",
    builtin: false,
    essential: false,
    api: "^1",
    extensionPoints: [SECRETARY_CONTRIBUTION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": zhCN },
    apply(ctx) {
      const contribution: SecretaryContribution = { id: SECRETARY_PLUGIN_ID };
      ctx.contribute(SECRETARY_CONTRIBUTION_POINT, contribution);
    },
  });
}

export const secretaryPlugin: PluginManifest = createSecretaryPlugin();
export default secretaryPlugin;
