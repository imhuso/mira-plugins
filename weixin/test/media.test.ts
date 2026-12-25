import { expect, test } from "vitest";
import { createHash } from "node:crypto";
import {
  decodeAesKey,
  decryptEcb,
  encryptEcb,
  encryptedSize,
} from "../src/media.ts";

test("AES keys decode from raw hex, base64(raw16) and base64(hex32)", () => {
  const raw = "00112233445566778899aabbccddeeff";
  const key = Buffer.from(raw, "hex");
  expect(decodeAesKey(raw)).toEqual(key);
  expect(decodeAesKey(key.toString("base64"))).toEqual(key);
  expect(decodeAesKey(Buffer.from(raw, "utf8").toString("base64"))).toEqual(
    key,
  );
  expect(decodeAesKey("not-a-key")).toBeNull();
});

test("PKCS7 encrypted size and ECB round-trip keep plaintext intact", () => {
  expect(encryptedSize(15)).toBe(16);
  expect(encryptedSize(16)).toBe(32);
  expect(encryptedSize(0)).toBe(16);
  const key = createHash("sha256").update("k").digest().subarray(0, 16);
  const plain = Buffer.from("一张图片的字节");
  expect(decryptEcb(encryptEcb(plain, key), key)).toEqual(plain);
});
