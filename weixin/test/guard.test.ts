import { expect, test } from "vitest";
import { checkRequest, transportGuard } from "../src/guard.ts";
import { PlatformError } from "../src/types.ts";

test("account reads pass, writes are blocked, login only drives the QR endpoints", () => {
  for (const [method, path] of [
    ["POST", "/ilink/bot/getupdates"],
    ["POST", "/ilink/bot/getconfig"],
    ["GET", "/c2c/download"],
  ] as const) {
    expect(() =>
      checkRequest({ method: method as "GET" | "POST", path }, "account"),
    ).not.toThrow();
  }
  for (const path of [
    "/ilink/bot/sendmessage",
    "/ilink/bot/sendtyping",
    "/ilink/bot/getuploadurl",
    "/c2c/upload",
  ]) {
    expect(() => checkRequest({ method: "POST", path }, "account")).toThrow(
      PlatformError,
    );
    expect(() =>
      transportGuard.check({ method: "POST", path }, "account"),
    ).toThrow(PlatformError);
  }
  expect(() =>
    checkRequest(
      { method: "GET", path: "/ilink/bot/get_bot_qrcode?bot_type=3" },
      "login",
    ),
  ).not.toThrow();
  expect(() =>
    checkRequest({ method: "GET", path: "/ilink/bot/get_qrcode_status" }, "login"),
  ).not.toThrow();
  expect(() =>
    checkRequest({ method: "GET", path: "/ilink/bot/get_bot_qrcode" }, "account"),
  ).toThrow(PlatformError);
  expect(() =>
    checkRequest({ method: "POST", path: "/ilink/bot/sendmessage" }, "login"),
  ).toThrow(PlatformError);
});
