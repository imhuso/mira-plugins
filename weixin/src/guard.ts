// Second readonly layer at the iLink transport exit. Account traffic may only read updates/config/media;
// the login client may only drive the QR endpoints. Everything else is a peer-visible write.
import { PlatformError } from "./types.ts";

export type WeixinRole = "account" | "login";

export interface RawRequest {
  readonly method: "GET" | "POST";
  /** Path after the base URL, e.g. `/ilink/bot/sendmessage`, `/c2c/download`. */
  readonly path: string;
}

const READS: Record<string, true> = {
  getupdates: true,
  getconfig: true,
  download: true,
};
const LOGIN: Record<string, true> = {
  get_bot_qrcode: true,
  get_qrcode_status: true,
};

function action(path: string): string {
  const clean = path.split("?")[0]!.replace(/\/+$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1);
}

export function checkRequest(request: RawRequest, role: WeixinRole): void {
  const name = action(request.path);
  if (Object.hasOwn(READS, name)) return;
  if (role === "login" && Object.hasOwn(LOGIN, name)) return;
  throw new PlatformError(
    "forbidden",
    `readonly: ${request.method} ${request.path} not allowed for ${role}`,
  );
}

export const transportGuard = {
  check: (request: RawRequest, _role?: WeixinRole) =>
    checkRequest(request, "account"),
};
