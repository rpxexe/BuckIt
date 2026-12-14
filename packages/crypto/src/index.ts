import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";

const KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
const AES_256_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export class CryptoError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
  }
}

export interface WrappedDataKey {
  keyId: string;
  wrappedDek: string;
  wrapIv: string;
  wrapTag: string;
}

/**
 * KMS-ready key management abstraction.
 * Implementations may wrap/unwrap DEKs via local environment master keys or cloud KMS APIs.
 */
export interface KeyManagementProvider {
  readonly activeKeyId: string;
  supportsKey(keyId: string): boolean;
  wrapDataKey(plaintextDek: Buffer, aadContext: string): Promise<WrappedDataKey>;
  unwrapDataKey(wrapped: WrappedDataKey, aadContext: string): Promise<Buffer>;
}

export const encryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  alg: z.literal("AES-256-GCM"),
  keyId: z.string().regex(KEY_ID_PATTERN),
  wrappedDek: z.string().min(1),
  wrapIv: z.string().min(1),
  wrapTag: z.string().min(1),
  iv: z.string().min(1),
  authTag: z.string().min(1),
  ciphertext: z.string().min(1),
});

export type EncryptedEnvelope = z.infer<typeof encryptedEnvelopeSchema>;

function decodeKeyMaterial(rawMaterial: string, keyId: string): Buffer {
  const trimmed = rawMaterial.trim();
  let keyBuffer: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, "hex");
  } else {
    keyBuffer = Buffer.from(trimmed, "base64");
  }

  if (keyBuffer.length !== AES_256_KEY_BYTES) {
    throw new CryptoError(
      "INVALID_KEY_MATERIAL",
      `Master key '${keyId}' must decode to exactly 32 bytes (64 hex chars or 32-byte base64)`,
    );
  }
  return keyBuffer;
}

/**
 * Parses a comma-separated keyring string (`k1:<hex_or_b64>,k2:<hex_or_b64>`).
 * Never includes raw key material in thrown error messages.
 */
export function parseMasterKeyRing(rawKeys: string): Map<string, Buffer> {
  const ring = new Map<string, Buffer>();
  const entries = rawKeys
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (entries.length === 0) {
    throw new CryptoError("EMPTY_KEY_RING", "At least one master encryption key is required");
  }

  for (const entry of entries) {
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) {
      throw new CryptoError(
        "INVALID_KEY_RING_ENTRY",
        "Key ring entries must use '<keyId>:<keyMaterial>' format",
      );
    }

    const keyId = entry.slice(0, colonIdx).trim();
    const rawMaterial = entry.slice(colonIdx + 1);
    if (!KEY_ID_PATTERN.test(keyId)) {
      throw new CryptoError("INVALID_KEY_ID", `Invalid encryption keyId '${keyId}'`);
    }
    if (ring.has(keyId)) {
      throw new CryptoError("DUPLICATE_KEY_ID", `Duplicate encryption keyId '${keyId}'`);
    }

    ring.set(keyId, decodeKeyMaterial(rawMaterial, keyId));
  }

  return ring;
}

function deriveWrappingKey(masterKey: Buffer, keyId: string): Buffer {
  const derived = hkdfSync(
    "sha256",
    masterKey,
    Buffer.from("buckit-envelope-kek-v1", "utf8"),
    Buffer.from(keyId, "utf8"),
    AES_256_KEY_BYTES,
  );
  return Buffer.from(derived);
}

/**
 * Environment-backed KeyManagementProvider supporting multi-key rotation.
 */
export class EnvKeyManagementProvider implements KeyManagementProvider {
  readonly activeKeyId: string;
  private readonly keys: ReadonlyMap<string, Buffer>;

  constructor(options: { keys: ReadonlyMap<string, Buffer>; activeKeyId: string }) {
    if (!options.keys.has(options.activeKeyId)) {
      throw new CryptoError(
        "UNKNOWN_ACTIVE_KEY_ID",
        `Active keyId '${options.activeKeyId}' was not found in keyring`,
      );
    }
    this.activeKeyId = options.activeKeyId;
    this.keys = options.keys;
  }

  static fromConfig(rawKeys: string, activeKeyId: string): EnvKeyManagementProvider {
    const keys = parseMasterKeyRing(rawKeys);
    return new EnvKeyManagementProvider({ keys, activeKeyId });
  }

  supportsKey(keyId: string): boolean {
    return this.keys.has(keyId);
  }

  async wrapDataKey(plaintextDek: Buffer, aadContext: string): Promise<WrappedDataKey> {
    if (plaintextDek.length !== AES_256_KEY_BYTES) {
      throw new CryptoError("INVALID_DEK_LENGTH", "Data encryption key must be 32 bytes");
    }
    const masterKey = this.keys.get(this.activeKeyId);
    if (!masterKey) {
      throw new CryptoError("MISSING_MASTER_KEY", `Missing master key '${this.activeKeyId}'`);
    }

    const kek = deriveWrappingKey(masterKey, this.activeKeyId);
    const wrapIv = randomBytes(GCM_IV_BYTES);
    try {
      const cipher = createCipheriv("aes-256-gcm", kek, wrapIv, {
        authTagLength: GCM_TAG_BYTES,
      });
      cipher.setAAD(Buffer.from(`${this.activeKeyId}:${aadContext}`, "utf8"));
      const wrapped = Buffer.concat([cipher.update(plaintextDek), cipher.final()]);
      const wrapTag = cipher.getAuthTag();
      return await Promise.resolve({
        keyId: this.activeKeyId,
        wrappedDek: wrapped.toString("base64"),
        wrapIv: wrapIv.toString("base64"),
        wrapTag: wrapTag.toString("base64"),
      });
    } finally {
      kek.fill(0);
    }
  }

  async unwrapDataKey(wrapped: WrappedDataKey, aadContext: string): Promise<Buffer> {
    const masterKey = this.keys.get(wrapped.keyId);
    if (!masterKey) {
      throw new CryptoError(
        "UNKNOWN_KEY_ID",
        `Cannot decrypt credential wrapped with unknown keyId '${wrapped.keyId}'`,
      );
    }

    const kek = deriveWrappingKey(masterKey, wrapped.keyId);
    try {
      const decipher = createDecipheriv("aes-256-gcm", kek, Buffer.from(wrapped.wrapIv, "base64"), {
        authTagLength: GCM_TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(`${wrapped.keyId}:${aadContext}`, "utf8"));
      decipher.setAuthTag(Buffer.from(wrapped.wrapTag, "base64"));
      const plaintextDek = Buffer.concat([
        decipher.update(Buffer.from(wrapped.wrappedDek, "base64")),
        decipher.final(),
      ]);
      return await Promise.resolve(plaintextDek);
    } catch (error) {
      if (error instanceof CryptoError) {
        throw error;
      }
      throw new CryptoError("KEY_UNWRAP_FAILED", "Failed to unwrap credential data key");
    } finally {
      kek.fill(0);
    }
  }
}

export async function encryptJsonCredential(
  kms: KeyManagementProvider,
  payload: unknown,
  aadContext: string,
): Promise<EncryptedEnvelope> {
  const dek = randomBytes(AES_256_KEY_BYTES);
  const iv = randomBytes(GCM_IV_BYTES);

  try {
    const wrapped = await kms.wrapDataKey(dek, aadContext);
    const cipher = createCipheriv("aes-256-gcm", dek, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    cipher.setAAD(Buffer.from(aadContext, "utf8"));
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      v: 1,
      alg: "AES-256-GCM",
      keyId: wrapped.keyId,
      wrappedDek: wrapped.wrappedDek,
      wrapIv: wrapped.wrapIv,
      wrapTag: wrapped.wrapTag,
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    dek.fill(0);
  }
}

export async function decryptJsonCredential<T>(
  kms: KeyManagementProvider,
  rawEnvelope: unknown,
  aadContext: string,
  schema?: z.ZodType<T>,
): Promise<T> {
  const envelopeParsed = encryptedEnvelopeSchema.safeParse(rawEnvelope);
  if (!envelopeParsed.success) {
    throw new CryptoError("INVALID_ENVELOPE", "Stored credential envelope format is invalid");
  }
  const envelope = envelopeParsed.data;
  const dek = await kms.unwrapDataKey(
    {
      keyId: envelope.keyId,
      wrappedDek: envelope.wrappedDek,
      wrapIv: envelope.wrapIv,
      wrapTag: envelope.wrapTag,
    },
    aadContext,
  );

  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, Buffer.from(envelope.iv, "base64"), {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aadContext, "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]);
    const parsedJson = JSON.parse(plaintext.toString("utf8")) as unknown;
    return schema ? schema.parse(parsedJson) : (parsedJson as T);
  } catch (error) {
    if (error instanceof CryptoError) {
      throw error;
    }
    throw new CryptoError("DECRYPT_FAILED", "Failed to decrypt credential payload");
  } finally {
    dek.fill(0);
  }
}

/**
 * Re-encrypts a credential envelope under the active KMS key using a fresh DEK and IV.
 */
export async function rotateEnvelopeKey(
  kms: KeyManagementProvider,
  rawEnvelope: unknown,
  aadContext: string,
): Promise<EncryptedEnvelope> {
  const payload = await decryptJsonCredential<unknown>(kms, rawEnvelope, aadContext);
  return encryptJsonCredential(kms, payload, aadContext);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function generatePkcePair(): {
  state: string;
  stateHash: string;
  codeVerifier: string;
  codeChallenge: string;
} {
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return {
    state,
    stateHash: sha256Hex(state),
    codeVerifier,
    codeChallenge,
  };
}

const ACCESS_KEY_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const S3_ACCESS_KEY_PREFIX = "BKIA";
const HMAC_SHA256_BLOCK_BYTES = 64;

export const sigV4MaterialSchema = z.object({
  v: z.literal(1),
  alg: z.literal("HMAC-SHA256-K0"),
  k0Base64: z.string().min(1),
});

export type SigV4MaterialPayload = z.infer<typeof sigV4MaterialSchema>;

/**
 * Derives the RFC 2104 HMAC-SHA256 base key for AWS SigV4 (`"AWS4" + secretAccessKey`).
 * When `"AWS4" + secret` exceeds the 64-byte SHA-256 block size, HMAC reduces the key
 * to `SHA256("AWS4" + secret)` (32 bytes), which is irreversible and retains full
 * SigV4 signature-derivation equivalence without retaining plaintext secret bytes.
 */
export function deriveSigV4BaseKey(secretAccessKey: string): Buffer {
  const kSecret = Buffer.from(`AWS4${secretAccessKey}`, "utf8");
  try {
    if (kSecret.length > HMAC_SHA256_BLOCK_BYTES) {
      return createHash("sha256").update(kSecret).digest();
    }
    return Buffer.from(kSecret);
  } finally {
    kSecret.fill(0);
  }
}

export interface GeneratedS3AccessKeyPair {
  accessKeyId: string;
  secretAccessKey: string;
  secretLast4: string;
  secretVerifierHash: string;
  derivationKey: Buffer;
}

/**
 * Generates an AWS-compatible access key ID (`BKIA` + 16 base32 chars) and a
 * 64-character secret access key whose `"AWS4" + secret` exceeds 64 bytes so only
 * its irreversible RFC 2104 SHA-256 base key (`K0`) ever needs to be stored.
 */
export function generateS3AccessKeyPair(): GeneratedS3AccessKeyPair {
  const entropy = randomBytes(16);
  let suffix = "";
  for (const byte of entropy) {
    suffix += ACCESS_KEY_ID_ALPHABET[byte & 31]!;
  }
  const accessKeyId = `${S3_ACCESS_KEY_PREFIX}${suffix}`;
  const secretAccessKey = randomBytes(48).toString("base64url");
  const secretLast4 = secretAccessKey.slice(-4);
  const secretVerifierHash = sha256Hex(secretAccessKey);
  const derivationKey = deriveSigV4BaseKey(secretAccessKey);

  return {
    accessKeyId,
    secretAccessKey,
    secretLast4,
    secretVerifierHash,
    derivationKey,
  };
}

export async function encryptSigV4DerivationMaterial(
  kms: KeyManagementProvider,
  derivationKey: Buffer,
  aadContext: string,
): Promise<EncryptedEnvelope> {
  if (derivationKey.length !== AES_256_KEY_BYTES) {
    throw new CryptoError(
      "INVALID_SIGV4_MATERIAL",
      "SigV4 derivation key material must be 32 bytes",
    );
  }
  const payload: SigV4MaterialPayload = {
    v: 1,
    alg: "HMAC-SHA256-K0",
    k0Base64: derivationKey.toString("base64"),
  };
  return encryptJsonCredential(kms, payload, aadContext);
}

export async function decryptSigV4DerivationMaterial(
  kms: KeyManagementProvider,
  rawEnvelope: unknown,
  aadContext: string,
): Promise<Buffer> {
  const payload = await decryptJsonCredential(kms, rawEnvelope, aadContext, sigV4MaterialSchema);
  const decoded = Buffer.from(payload.k0Base64, "base64");
  if (decoded.length !== AES_256_KEY_BYTES) {
    throw new CryptoError(
      "INVALID_SIGV4_MATERIAL",
      "Decrypted SigV4 derivation material has invalid length",
    );
  }
  return decoded;
}

export function verifyS3SecretVerifierHash(
  secretAccessKey: string,
  expectedVerifierHash: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(expectedVerifierHash)) {
    return false;
  }
  const actual = Buffer.from(sha256Hex(secretAccessKey), "hex");
  const expected = Buffer.from(expectedVerifierHash, "hex");
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}
