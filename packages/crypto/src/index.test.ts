import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CryptoError,
  EnvKeyManagementProvider,
  decryptJsonCredential,
  encryptJsonCredential,
  generatePkcePair,
  parseMasterKeyRing,
  rotateEnvelopeKey,
} from "./index.js";

const KEY_1 = randomBytes(32).toString("hex");
const KEY_2 = randomBytes(32).toString("base64");

describe("@buckit/crypto", () => {
  it("encrypts and decrypts credentials bound to AAD context", async () => {
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");
    const aad = "org-1:conn-1";

    const envelope = await encryptJsonCredential(
      kms,
      { accessKeyId: "AKIA123", secretAccessKey: "super-secret" },
      aad,
    );

    expect(envelope.keyId).toBe("k1");
    expect(JSON.stringify(envelope)).not.toContain("super-secret");
    expect(JSON.stringify(envelope)).not.toContain("AKIA123");

    const decrypted = await decryptJsonCredential(
      kms,
      envelope,
      aad,
      z.object({ accessKeyId: z.string(), secretAccessKey: z.string() }),
    );
    expect(decrypted).toEqual({ accessKeyId: "AKIA123", secretAccessKey: "super-secret" });

    // Wrong organization/connection AAD must fail authentication
    await expect(decryptJsonCredential(kms, envelope, "org-2:conn-1")).rejects.toThrow(CryptoError);
  });

  it("rejects tampered ciphertext and supports key rotation across key versions", async () => {
    const kmsV1 = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");
    const aad = "org-1:conn-2";
    const envelopeV1 = await encryptJsonCredential(kmsV1, { refreshToken: "rt-secret" }, aad);

    const tampered = {
      ...envelopeV1,
      ciphertext: Buffer.from("tampered-bytes").toString("base64"),
    };
    await expect(decryptJsonCredential(kmsV1, tampered, aad)).rejects.toThrow(CryptoError);

    // Rotate from k1 -> k2 with both keys in keyring
    const kmsDual = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1},k2:${KEY_2}`, "k2");
    const envelopeV2 = await rotateEnvelopeKey(kmsDual, envelopeV1, aad);
    expect(envelopeV2.keyId).toBe("k2");
    expect(envelopeV2.iv).not.toBe(envelopeV1.iv);

    // Once rotated, k2 alone can decrypt without k1
    const kmsV2Only = EnvKeyManagementProvider.fromConfig(`k2:${KEY_2}`, "k2");
    const decrypted = await decryptJsonCredential<{ refreshToken: string }>(
      kmsV2Only,
      envelopeV2,
      aad,
    );
    expect(decrypted.refreshToken).toBe("rt-secret");
    await expect(decryptJsonCredential(kmsV2Only, envelopeV1, aad)).rejects.toThrow(CryptoError);
  });

  it("rejects malformed keyring entries without leaking key material", () => {
    const badSecret = "not-32-bytes-secret-value";
    let caught: unknown;
    try {
      parseMasterKeyRing(`k1:${badSecret}`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CryptoError);
    expect((caught as CryptoError).message).not.toContain(badSecret);
  });

  it("generates valid PKCE S256 verifier, challenge, and hashed state", () => {
    const pkce = generatePkcePair();
    const expectedChallenge = createHash("sha256")
      .update(pkce.codeVerifier, "ascii")
      .digest("base64url");
    expect(pkce.codeChallenge).toBe(expectedChallenge);
    expect(pkce.stateHash).toHaveLength(64);
    expect(pkce.stateHash).not.toBe(pkce.state);
  });
});
