import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { expect, it } from "vitest";
import { happLink } from "@/app/auth/v1/session/subscriptions/connect/happ-link";

const prefix = "happ://crypt4/";

it("encrypts the subscription link so that the key's owner reads it back", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 4096 });
  const link = happLink("https://sub.example/abc", pair.publicKey.export({ type: "spki", format: "pem" }).toString())!;
  const block = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_NO_PADDING }, Buffer.from(link.slice(prefix.length), "base64"));
  expect([block[0], block[1]]).toEqual([0, 2]);
  expect(block.subarray(block.indexOf(0, 2) + 1).toString()).toBe("https://sub.example/abc");
});

it("uses Happ's own 4096-bit key and gives up on a link that does not fit", () => {
  const link = happLink("https://sub.example/abc")!;
  expect(link.startsWith(prefix)).toBe(true);
  expect(Buffer.from(link.slice(prefix.length), "base64")).toHaveLength(512);
  expect(happLink("https://sub.example/" + "a".repeat(600))).toBeNull();
});
