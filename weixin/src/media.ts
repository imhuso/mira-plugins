// iLink CDN media: AES-128-ECB + PKCS7, one upload URL from getuploadurl, one encrypted query param per file.
import { createCipheriv, createDecipheriv } from "node:crypto";
import { CDN_BASE_URL, type CdnMedia } from "./client.ts";
import { PlatformError } from "./types.ts";

/** Two key encodings are in the wild: base64(raw16) and base64(hex32); inbound images add a raw hex field. */
export function decodeAesKey(value: string | undefined): Buffer | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^[0-9a-f]{32}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.length === 16) return bytes;
  const text = bytes.toString("utf8");
  if (bytes.length === 32 && /^[0-9a-f]{32}$/i.test(text)) {
    return Buffer.from(text, "hex");
  }
  return null;
}

export function mediaKey(
  media: CdnMedia | undefined,
  imageKey?: string,
): Buffer | null {
  return decodeAesKey(imageKey) ?? decodeAesKey(media?.aes_key);
}

export function encryptEcb(plaintext: Uint8Array, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptEcb(ciphertext: Uint8Array, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Encrypted size for getuploadurl: PKCS7 pads the last block even when the plaintext fills it. */
export function encryptedSize(rawSize: number): number {
  return Math.ceil((rawSize + 1) / 16) * 16;
}

export async function uploadMedia(file: {
  fetch: typeof fetch;
  param: string;
  filekey: string;
  ciphertext: Uint8Array;
  signal?: AbortSignal;
}): Promise<string> {
  const url = new URL(`${CDN_BASE_URL}/c2c/upload`);
  url.searchParams.set("encrypted_query_param", file.param);
  url.searchParams.set("filekey", file.filekey);
  const response = await file.fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file.ciphertext,
    signal: file.signal,
  });
  if (!response.ok) {
    throw new PlatformError(
      "other",
      `CDN upload HTTP ${response.status}${
        response.headers.get("x-error-message")
          ? `: ${response.headers.get("x-error-message")}`
          : ""
      }`,
    );
  }
  const encrypted = response.headers.get("x-encrypted-param");
  if (!encrypted) {
    throw new PlatformError("other", "CDN upload returned no x-encrypted-param");
  }
  return encrypted;
}

export async function downloadMedia(file: {
  fetch: typeof fetch;
  param: string;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const url = new URL(`${CDN_BASE_URL}/c2c/download`);
  url.searchParams.set("encrypted_query_param", file.param);
  const response = await file.fetch(url, {
    method: "GET",
    signal: file.signal,
  });
  if (!response.ok) {
    throw new PlatformError("other", `CDN download HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
