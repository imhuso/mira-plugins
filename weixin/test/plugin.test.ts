import { createKernel } from "@mira/kernel";
import { CHANNEL_CONTRIBUTION_POINT, type ChannelProvider } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import defaultWeixinPlugin, { createWeixinPlugin, WEIXIN_CHANNEL_ID } from "../src/index.ts";

describe("weixin plugin contract", () => {
  it("exports an optional default plugin manifest without setup()", async () => {
    expect(defaultWeixinPlugin.id).toBe(WEIXIN_CHANNEL_ID);
    expect(defaultWeixinPlugin.builtin).toBe(false);

    const kv = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: WEIXIN_CHANNEL_ID, enabled: true, config: {} }],
      },
    });
    kernel.services.register("app", {
      forPlugin() {
        return {
          channels: {
            emitInbound(msg: unknown) {
              return msg;
            },
            listMessages() {
              return [];
            },
            notifyUpdated() {},
          },
          views: { invalidate() {} },
          storage: {
            async get(k: string) {
              return kv.get(k);
            },
            async set(k: string, v: unknown) {
              kv.set(k, v);
            },
            async delete(k: string) {
              kv.delete(k);
            },
          },
          secrets: {
            async get(k: string) {
              return secrets.get(k);
            },
            async set(k: string, v: string) {
              secrets.set(k, v);
            },
            async delete(k: string) {
              secrets.delete(k);
            },
          },
        };
      },
    });

    kernel.register(createWeixinPlugin());
    await kernel.reconcile();

    const provider = kernel.contributions
      .getAll<ChannelProvider>(CHANNEL_CONTRIBUTION_POINT)
      .find((p) => p.id === WEIXIN_CHANNEL_ID)!;
    expect(provider).toBeDefined();
    expect(provider.qrLogin).toBeDefined();
    expect(provider.setup).toBeUndefined();

    await kernel.dispose();
  });
});
