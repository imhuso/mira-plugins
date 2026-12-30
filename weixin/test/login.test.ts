import { expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WeixinLogin } from "../src/login.ts";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

test("QR login polls wait/scaned, refreshes on expired, persists credentials and reuses the account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mira-weixin-login-"));
  const calls: string[] = [];
  let qr = 1;
  let statusStep = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname.endsWith("/get_bot_qrcode")) {
      qr++;
      return json({
        qrcode: `qr-${qr}`,
        qrcode_img_content: `https://weixin.qq.com/x/qr-${qr}`,
      });
    }
    if (url.pathname.endsWith("/get_qrcode_status")) {
      statusStep++;
      if (statusStep === 1) return json({ status: "scaned" });
      if (statusStep === 2) return json({ status: "expired" });
      return json({
        status: "confirmed",
        bot_token: "token",
        ilink_bot_id: "bot@im.bot",
        ilink_user_id: "user@im.wechat",
        baseurl: "https://ilinkai.weixin.qq.com",
      });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch;
  try {
    const flow = new WeixinLogin({ dataDir: () => dir, fetch: fetchImpl });
    const start = await flow.start({});
    if (!("lid" in start)) throw new Error("missing qr step");
    expect(start.next.step).toBe("qr");
    expect(start.next.qr.startsWith("https://weixin.qq.com/x/qr-")).toBe(true);
    const scanned = await flow.submit(start.lid, "qr", {});
    expect(scanned).toMatchObject({
      lid: start.lid,
      next: { step: "qr", hint: "Scanned. Please confirm sign-in on your phone." },
    });
    const expired = await flow.submit(start.lid, "qr", {});
    if (!("lid" in expired)) throw new Error("missing refreshed qr");
    expect(expired.next.qr).toBe("https://weixin.qq.com/x/qr-3");
    const done = await flow.submit(start.lid, "qr", {});
    expect(done).toEqual({
      done: { accountDir: join(dir, "accounts", "1"), existed: false },
    });
    expect(
      JSON.parse(readFileSync(join(dir, "accounts/1/weixin.json"), "utf8")),
    ).toMatchObject({
      botId: "bot@im.bot",
      token: "token",
      userId: "user@im.wechat",
    });
    expect(
      JSON.parse(readFileSync(join(dir, "accounts/1/channel.json"), "utf8")),
    ).toEqual({ kind: "weixin" });

    statusStep = 100;
    const again = await flow.start({});
    if (!("lid" in again)) throw new Error("missing qr step");
    const relogin = await flow.submit(again.lid, "qr", {});
    expect(relogin).toEqual({
      done: { accountDir: join(dir, "accounts", "1"), existed: true },
    });
    expect(
      calls.filter((path) => path.endsWith("/get_bot_qrcode")),
    ).toHaveLength(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
