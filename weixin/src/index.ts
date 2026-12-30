import pluginReadme from "../README.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  CHANNEL_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelConnectionState,
  type ChannelInboundEvent,
  type ChannelInboundMessage,
  type ChannelMessageRecord,
  type ChannelOutboundMessage,
  type ChannelProvider,
  type ChannelQrLoginDriver,
  type ChannelSendResult,
  type ChannelStatus,
  type CommandDefinition,
  type PluginPageContribution,
  type PluginViewBlock,
} from "@mira/ui-api";
import { z } from "zod";
import { type Credentials, DEFAULT_BASE_URL } from "./client.ts";
import { WeixinLogin } from "./login.ts";
import { WeixinPlatform } from "./platform.ts";
import {
  PlatformError,
  type RunMode,
  WEIXIN_CAPS,
  createMemoryIdMap,
} from "./types.ts";

export {
  WEIXIN_CAPS,
  WeixinLogin,
  WeixinPlatform,
  PlatformError,
};
export * from "./client.ts";
export * from "./guard.ts";
export * from "./map.ts";
export * from "./media.ts";
export * from "./types.ts";

export const WEIXIN_CHANNEL_ID = "weixin";
export const WEIXIN_PAGE_ID = "weixin.channel";

const SECRET_BOT_TOKEN_KEY = "botToken";
const STORAGE_ACCOUNT_META_KEY = "accountMeta";

interface StoredWeixinAccountMeta {
  readonly botId: string;
  readonly userId: string;
  readonly baseUrl: string;
  readonly savedAt: string;
}

export const weixinSettingsSchema = z.object({
  apiBaseUrl: z
    .string()
    .default(DEFAULT_BASE_URL)
    .describe("WeChat messaging channel service URL (iLink Bot API base URL)."),
  readonlyMode: z
    .boolean()
    .default(false)
    .describe("Rehearsal mode for local testing: blocks all outbound messages."),
});

export type WeixinSettings = z.output<typeof weixinSettingsSchema>;

interface ScopedAppLike {
  readonly channels: {
    emitInbound(message: ChannelInboundMessage): ChannelMessageRecord;
    listMessages(options?: {
      readonly channelId?: string;
      readonly limit?: number;
    }): readonly ChannelMessageRecord[];
    notifyUpdated(channelId?: string): void;
  };
  readonly views: {
    invalidate(pageId?: string): void;
  };
  readonly storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<void>;
  };
  readonly secrets: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

interface AppHostLike {
  forPlugin(pluginId: string): ScopedAppLike;
}

export interface WeixinPluginOptions {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly stateDir?: string;
}

function resolveWeixinStateDir(explicitDir?: string): string {
  if (explicitDir) return explicitDir;
  const miraHome =
    process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "plugins-data", "weixin");
}

function mapPlatformState(state: string): ChannelConnectionState {
  switch (state) {
    case "online":
      return "connected";
    case "connecting":
      return "connecting";
    case "error":
      return "error";
    default:
      return "disconnected";
  }
}

export function createWeixinPlugin(
  options: WeixinPluginOptions = {},
): PluginManifest<typeof weixinSettingsSchema> {
  return definePlugin({
    id: WEIXIN_CHANNEL_ID,
    name: en.name,
    description: en.description,
    version: "0.2.0",
    author: "Mira",
    builtin: false,
    essential: false,
    api: "^1.1",
    requires: ["app"],
    extensionPoints: [
      CHANNEL_CONTRIBUTION_POINT,
      UI_PAGE_CONTRIBUTION_POINT,
      COMMAND_CONTRIBUTION_POINT,
    ],
    readme: pluginReadme,
    locales: { en, "zh-CN": zhCN },
    settings: weixinSettingsSchema,
    apply(ctx) {
      const app = ctx.service<AppHostLike>("app").forPlugin(WEIXIN_CHANNEL_ID);
      const baseStateDir = resolveWeixinStateDir(options.stateDir);
      const accountDir = path.join(baseStateDir, "account");
      const ids = createMemoryIdMap();

      const inboundSubscribers = new Set<
        (event: ChannelInboundEvent) => void | Promise<void>
      >();

      let currentMeta: StoredWeixinAccountMeta | null = null;
      let platform: WeixinPlatform | null = null;
      let reauthRequired = false;
      let lastError: string | undefined;
      let disposed = false;

      const resolveRunMode = (): RunMode =>
        ctx.config.readonlyMode || process.env.MIRA_WEIXIN_MODE === "readonly"
          ? "readonly"
          : "live";

      const notifyChange = () => {
        app.channels.notifyUpdated(WEIXIN_CHANNEL_ID);
        app.views.invalidate(WEIXIN_PAGE_ID);
      };

      const stopPlatform = async () => {
        const prev = platform;
        platform = null;
        if (prev) {
          await prev.close();
        }
      };

      const startPlatformWithCredentials = async (creds: Credentials) => {
        await stopPlatform();
        if (disposed) return;

        currentMeta = {
          botId: creds.botId,
          userId: creds.userId,
          baseUrl: creds.baseUrl,
          savedAt: creds.savedAt,
        };
        reauthRequired = false;
        lastError = undefined;

        const inst = new WeixinPlatform(
          resolveRunMode(),
          {
            accountDir,
            mode: resolveRunMode(),
            ids,
            credentials: creds,
            t: (key, params) => ctx.t(key, params),
          },
          {
            fetch: options.fetchImpl,
            now: options.now,
          },
        );
        platform = inst;

        inst.on("state", ({ state }) => {
          if (platform !== inst) return;
          if (inst.isReauthRequired()) {
            reauthRequired = true;
            lastError = undefined;
          } else if (state === "online") {
            reauthRequired = false;
            lastError = undefined;
          }
          notifyChange();
        });

        inst.on("message", (msg) => {
          if (platform !== inst || msg.out) return;
          const text = msg.text.trim();
          if (!text) return;
          const peerId = ids.toRaw("user", msg.chatId) ?? creds.userId;
          const timestamp = msg.ts * 1000;
          const messageId = `wx_${msg.chatId}_${msg.id}`;

          app.channels.emitInbound({
            id: messageId,
            channelId: WEIXIN_CHANNEL_ID,
            target: peerId,
            senderId: peerId,
            senderName: msg.sender,
            text,
            timestamp,
          });

          const event: ChannelInboundEvent = {
            kind: "text",
            channelId: WEIXIN_CHANNEL_ID,
            peerId,
            senderId: peerId,
            senderName: msg.sender,
            text,
            messageId,
            ...(msg.quoted ? { quoted: true } : {}),
            timestamp,
          };
          for (const sub of inboundSubscribers) {
            void Promise.resolve(sub(event)).catch(() => {});
          }
          notifyChange();
        });

        try {
          await inst.me();
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          if (err instanceof PlatformError && err.code === "auth-invalid") {
            reauthRequired = true;
          }
        }
        notifyChange();
      };

      const restoreSavedSession = async () => {
        try {
          const [meta, token] = await Promise.all([
            app.storage.get<StoredWeixinAccountMeta>(STORAGE_ACCOUNT_META_KEY),
            app.secrets.get(SECRET_BOT_TOKEN_KEY),
          ]);
          if (!meta || !token || disposed) return;
          await startPlatformWithCredentials({
            botId: meta.botId,
            userId: meta.userId,
            baseUrl:
              ctx.config.apiBaseUrl.trim() || meta.baseUrl || DEFAULT_BASE_URL,
            token,
            savedAt: meta.savedAt,
          });
        } catch {
          // Ignore restore errors on cold boot
        }
      };
      void restoreSavedSession();

      let activeLogin: WeixinLogin | null = null;
      const loginCredsByLid = new Map<string, Credentials>();

      const getLoginFlow = (): WeixinLogin => {
        if (!activeLogin) {
          activeLogin = new WeixinLogin({
            dataDir: () => path.join(baseStateDir, "login"),
            baseUrl: ctx.config.apiBaseUrl.trim() || DEFAULT_BASE_URL,
            mode: resolveRunMode(),
            fetch: options.fetchImpl,
            memoryOnlyCredentials: true,
            t: (key, params) => ctx.t(key, params),
          });
        }
        return activeLogin;
      };

      const qrLogin: ChannelQrLoginDriver = {
        async start() {
          const flow = getLoginFlow();
          const state = await flow.start({});
          if (!("lid" in state)) {
            throw new Error("Unexpected immediate completion during QR start");
          }
          return {
            loginId: state.lid,
            qrContent: state.next.qr,
            hint: state.next.hint,
          };
        },
        async poll(loginId: string) {
          const flow = getLoginFlow();
          const state = await flow.submit(loginId, "qr", {});
          if ("done" in state) {
            const creds = state.done.credentials ?? loginCredsByLid.get(loginId);
            loginCredsByLid.delete(loginId);
            if (!creds) {
              throw new Error(ctx.t("login.missingCredentials"));
            }
            const meta: StoredWeixinAccountMeta = {
              botId: creds.botId,
              userId: creds.userId,
              baseUrl: creds.baseUrl,
              savedAt: creds.savedAt,
            };
            await app.secrets.set(SECRET_BOT_TOKEN_KEY, creds.token);
            await app.storage.set(STORAGE_ACCOUNT_META_KEY, meta);
            await startPlatformWithCredentials(creds);
            return {
              status: "confirmed",
              loginId,
              peerId: creds.userId,
              account: creds.botId,
            };
          }
          return {
            status: state.next.status ?? "waiting",
            loginId,
            qrContent: state.next.qr,
            hint: state.next.hint,
          };
        },
        async cancel(loginId: string) {
          loginCredsByLid.delete(loginId);
          await activeLogin?.cancel(loginId);
        },
      };

      const computeStatus = (): ChannelStatus => {
        if (reauthRequired || platform?.isReauthRequired()) {
          return {
            state: "error",
            ...(currentMeta?.botId ? { account: currentMeta.botId } : {}),
            error: ctx.t("status.reauthRequired"),
            reauthRequired: true,
            pushReachable: false,
            pushHint: ctx.t("status.reauthHint"),
            updatedAt: Date.now(),
          };
        }
        if (!platform || !currentMeta) {
          return {
            state: "disconnected",
            pushReachable: false,
            updatedAt: Date.now(),
          };
        }
        const pushCheck = platform.canPushToPeer(currentMeta.userId);
        return {
          state: mapPlatformState(platform.state()),
          account: currentMeta.botId,
          ...(lastError ? { error: lastError } : {}),
          reauthRequired: false,
          pushReachable: pushCheck.ok,
          ...(pushCheck.hint ? { pushHint: pushCheck.hint } : {}),
          updatedAt: Date.now(),
        };
      };

      const logout = async () => {
        if (platform) {
          await platform.logOut().catch(() => {});
        }
        await stopPlatform();
        currentMeta = null;
        reauthRequired = false;
        lastError = undefined;
        await app.secrets.delete(SECRET_BOT_TOKEN_KEY).catch(() => {});
        await app.storage.delete(STORAGE_ACCOUNT_META_KEY).catch(() => {});
        notifyChange();
      };

      ctx.onConfig(() => {
        activeLogin = null;
        void restoreSavedSession();
      });

      ctx.onDispose(async () => {
        disposed = true;
        inboundSubscribers.clear();
        await stopPlatform();
      });

      const provider: ChannelProvider = {
        id: WEIXIN_CHANNEL_ID,
        get name() {
          return ctx.t("channel.name");
        },
        get description() {
          return ctx.t("channel.description");
        },
        icon: "message-circle",
        caps: {
          buttons: false,
          proactive: false,
        },
        qrLogin,
        status: () => computeStatus(),
        canProactivePush(target: string) {
          if (!platform) {
            return { ok: false, hint: ctx.t("status.notScanned") };
          }
          const peer = target.trim() || currentMeta?.userId || "";
          if (!peer) {
            return { ok: false, hint: ctx.t("status.notBound") };
          }
          return platform.canPushToPeer(peer);
        },
        async send(message: ChannelOutboundMessage): Promise<ChannelSendResult> {
          if (!platform || !currentMeta) {
            return {
              ok: false,
              error: ctx.t("status.notConnectedSend"),
            };
          }
          const peer = (message.target ?? "").trim() || currentMeta.userId;
          try {
            const sent = await platform.sendTextToPeer(peer, message.text);
            notifyChange();
            return {
              ok: true,
              messageId: String(sent.id),
              target: peer,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof PlatformError && err.code === "auth-invalid") {
              reauthRequired = true;
              lastError = undefined;
            } else {
              lastError = msg;
            }
            notifyChange();
            return {
              ok: false,
              target: peer,
              error: msg,
            };
          }
        },
        async listTargets() {
          if (!currentMeta) return [];
          return [
            {
              id: currentMeta.userId,
              name: ctx.t("target.private", { id: currentMeta.userId.slice(0, 12) }),
              kind: "dm" as const,
            },
          ];
        },
        onInbound(handler) {
          inboundSubscribers.add(handler);
          return () => {
            inboundSubscribers.delete(handler);
          };
        },
        async sendTyping(target: string) {
          if (!platform || !currentMeta) return;
          const peer = target.trim() || currentMeta.userId;
          await platform.pulseTyping(peer).catch(() => {});
        },
        logout,
      };

      ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);

      const page: PluginPageContribution = {
        id: WEIXIN_PAGE_ID,
        pluginId: WEIXIN_CHANNEL_ID,
        slot: UI_PAGE_CONTRIBUTION_POINT,
        scope: "global",
        get title() {
          return ctx.t("page.title");
        },
        get description() {
          return ctx.t("page.description");
        },
        icon: "message-circle",
        order: 31,
        async render() {
          const st = computeStatus();
          const recent = app.channels.listMessages({
            channelId: WEIXIN_CHANNEL_ID,
            limit: 30,
          });
          const blocks: PluginViewBlock[] = [];

          if (st.reauthRequired) {
            blocks.push({
              type: "notice",
              tone: "danger",
              title: ctx.t("page.notice.expiredTitle"),
              message: ctx.t("page.notice.expiredMessage"),
            });
            blocks.push({
              type: "command",
              title: ctx.t("page.notice.reloginCommandTitle"),
              command: "mira remote-control bind weixin",
            });
          } else if (st.state === "disconnected") {
            blocks.push({
              type: "notice",
              tone: "warning",
              title: ctx.t("page.notice.notBoundTitle"),
              message: ctx.t("page.notice.notBoundMessage"),
            });
          } else if (!st.pushReachable && st.pushHint) {
            blocks.push({
              type: "notice",
              tone: "warning",
              title: ctx.t("page.notice.pushUnreachableTitle"),
              message: st.pushHint,
            });
          }

          blocks.push({
            type: "key-value",
            title: ctx.t("page.status.title"),
            entries: [
              {
                label: ctx.t("page.status.connectionLabel"),
                value: st.reauthRequired
                  ? ctx.t("status.reauthRequired")
                  : st.state === "connected"
                    ? ctx.t("status.connected")
                    : st.state === "connecting"
                      ? ctx.t("status.connecting")
                      : ctx.t("status.disconnected"),
              },
              {
                label: ctx.t("page.status.botLabel"),
                value: st.account ?? ctx.t("status.notLoggedIn"),
                mono: true,
              },
              {
                label: ctx.t("page.status.pushLabel"),
                value: st.pushReachable
                  ? ctx.t("push.reachable")
                  : (st.pushHint ?? ctx.t("push.waitingForInbound")),
              },
            ],
          });

          blocks.push({
            type: "list",
            title: ctx.t("page.messages.title"),
            emptyMessage: ctx.t("page.messages.empty"),
            items: recent
              .slice()
              .reverse()
              .map((m) => ({
                id: m.id,
                title: m.text,
                subtitle:
                  m.direction === "inbound"
                    ? ctx.t("page.messages.from", {
                        sender: m.senderName ?? ctx.t("channel.name"),
                      })
                    : ctx.t("page.messages.to", { target: m.target }),
                badges: [
                  {
                    label: ctx.t(
                      m.direction === "inbound"
                        ? "page.messages.inbound"
                        : "page.messages.outbound",
                    ),
                    tone: m.direction === "inbound" ? "brand" : "success",
                  },
                ],
                meta: new Date(m.timestamp).toLocaleTimeString(),
              })),
          });

          return {
            title: ctx.t("page.title"),
            subtitle: st.account
              ? ctx.t("page.subtitle.connected", { account: st.account })
              : ctx.t("page.subtitle.default"),
            headerActions: currentMeta
              ? [
                  {
                    id: "logout",
                    label: ctx.t("page.action.logout"),
                    icon: "log-out",
                    variant: "default",
                  },
                ]
              : [],
            blocks,
          };
        },
        async onAction(actionId) {
          if (actionId === "logout") {
            await logout();
            return {
              ok: true,
              message: ctx.t("page.action.loggedOut"),
              tone: "success",
            };
          }
          return {
            ok: false,
            message: ctx.t("page.action.unknown", { actionId }),
            tone: "warning",
          };
        },
      };
      ctx.contribute(UI_PAGE_CONTRIBUTION_POINT, page);

      const statusCmd: CommandDefinition = {
        id: "weixin.status",
        domain: "weixin",
        action: "status",
        kind: "query",
        description: "Get WeChat iLink channel connection and push reachability status",
        inputSchema: { type: "object", properties: {} },
        handler: () => computeStatus(),
      };

      const logoutCmd: CommandDefinition = {
        id: "weixin.logout",
        domain: "weixin",
        action: "logout",
        kind: "command",
        description: "Log out of WeChat iLink Bot and clear stored credentials",
        inputSchema: { type: "object", properties: {} },
        handler: async () => {
          await logout();
          return { ok: true };
        },
      };

      ctx.contribute(COMMAND_CONTRIBUTION_POINT, statusCmd);
      ctx.contribute(COMMAND_CONTRIBUTION_POINT, logoutCmd);
    },
  });
}

export const weixinPlugin = createWeixinPlugin();
export default weixinPlugin;
