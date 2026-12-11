# Key Management & Envelope Encryption (`@buckit/crypto`)

Provider credentials (`accessKeyId`, `secretAccessKey`, Google Drive `accessToken` / `refreshToken`, and OAuth PKCE `codeVerifier`) are encrypted at rest before being persisted in PostgreSQL.

## Abstraction (`KeyManagementProvider`)

All callers depend exclusively on the `KeyManagementProvider` interface in [packages/crypto/src/index.ts](file:///c:/Rishabh/buckit/packages/crypto/src/index.ts):

```ts
export interface KeyManagementProvider {
  readonly activeKeyId: string;
  supportsKey(keyId: string): boolean;
  wrapDataKey(plaintextDek: Buffer, aadContext: string): Promise<WrappedDataKey>;
  unwrapDataKey(wrapped: WrappedDataKey, aadContext: string): Promise<Buffer>;
}
```

- **`EnvKeyManagementProvider`** (Phase 3 default): Reads a versioned keyring (`CREDENTIALS_ENCRYPTION_KEYS`) and active key (`CREDENTIALS_ACTIVE_KEY_ID`), derives a dedicated 256-bit wrapping key per `keyId` via HKDF-SHA256, and wraps per-record DEKs with `AES-256-GCM`.
- **Cloud KMS Migration Path**: Replacing `EnvKeyManagementProvider` with AWS KMS, GCP Cloud KMS, or HashiCorp Vault requires implementing `wrapDataKey` / `unwrapDataKey` against the KMS API with zero database schema changes.

## Envelope Format & AAD Binding

Each stored `credentials_encrypted` JSON payload uses versioned envelope format (`v: 1`, `alg: "AES-256-GCM"`):

1. A fresh random 256-bit Data Encryption Key (DEK) and 96-bit IV are generated per write.
2. The credential JSON is encrypted with `AES-256-GCM` using Additional Authenticated Data (AAD) bound to the tenant & record (`provider-conn:<organizationId>:<connectionId>` or `oauth-state:<organizationId>:<stateHash>`), preventing ciphertext transplantation across organizations or rows.
3. The DEK is wrapped by `KeyManagementProvider` using AAD `<keyId>:<aadContext>`, and plaintext DEK buffers are zeroed in `finally`.

## Zero-Downtime Key Rotation

1. Add the new key to `CREDENTIALS_ENCRYPTION_KEYS` alongside the old key and update `CREDENTIALS_ACTIVE_KEY_ID`:
   - `CREDENTIALS_ENCRYPTION_KEYS=k1:<old_hex>,k2:<new_hex>`
   - `CREDENTIALS_ACTIVE_KEY_ID=k2`
2. Restart/deploy `management-api`. Existing `k1` records continue decrypting via `k1`, while new connections and token refreshes automatically encrypt under `k2`.
3. Rotate existing records via `POST /api/v1/orgs/:orgId/providers/:providerId/rotate-key` (unwraps with `k1`, re-encrypts with a fresh DEK under `k2`, updates `encryption_key_id = 'k2'`, and records a `provider.key_rotated` audit event).
4. Once no active rows reference `k1`, remove `k1` from `CREDENTIALS_ENCRYPTION_KEYS`.
