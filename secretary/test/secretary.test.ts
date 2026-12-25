import { createKernel } from "@mira/kernel";
import {
  SECRETARY_CONTRIBUTION_POINT,
  type SecretaryContribution,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import defaultSecretaryPlugin, {
  createSecretaryPlugin,
  SECRETARY_PLUGIN_ID,
} from "../src/index.ts";

describe("secretary plugin", () => {
  it("exports an optional default plugin manifest targeting the secretary extension point", () => {
    expect(defaultSecretaryPlugin.id).toBe(SECRETARY_PLUGIN_ID);
    expect(defaultSecretaryPlugin.builtin).toBe(false);
    expect(defaultSecretaryPlugin.essential).toBe(false);
    expect(defaultSecretaryPlugin.extensionPoints).toEqual([
      SECRETARY_CONTRIBUTION_POINT,
    ]);
    expect(defaultSecretaryPlugin.name).toMatch(/秘书/);
    expect(defaultSecretaryPlugin.name).toMatch(/Secretary/);
    expect(defaultSecretaryPlugin.description).toMatch(/跨项目统筹助手/);
    expect(defaultSecretaryPlugin.description).toMatch(/cross-project assistant/i);
    expect(defaultSecretaryPlugin.readme).toEqual(expect.stringMatching(/\S/));
  });

  it("contributes SECRETARY_CONTRIBUTION_POINT while enabled and removes it on disable/dispose", async () => {
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: SECRETARY_PLUGIN_ID, enabled: true, config: {} }],
      },
    });
    kernel.register(createSecretaryPlugin());
    await kernel.reconcile();

    expect(
      kernel.contributions.getAll<SecretaryContribution>(
        SECRETARY_CONTRIBUTION_POINT,
      ),
    ).toEqual([{ id: SECRETARY_PLUGIN_ID }]);

    kernel.setPluginEnabled(SECRETARY_PLUGIN_ID, false);
    await kernel.reconcile();
    expect(
      kernel.contributions.getAll<SecretaryContribution>(
        SECRETARY_CONTRIBUTION_POINT,
      ),
    ).toEqual([]);

    kernel.setPluginEnabled(SECRETARY_PLUGIN_ID, true);
    await kernel.reconcile();
    expect(
      kernel.contributions.getAll<SecretaryContribution>(
        SECRETARY_CONTRIBUTION_POINT,
      ),
    ).toEqual([{ id: SECRETARY_PLUGIN_ID }]);

    await kernel.dispose();
    expect(
      kernel.contributions.getAll<SecretaryContribution>(
        SECRETARY_CONTRIBUTION_POINT,
      ),
    ).toEqual([]);
  });
});
