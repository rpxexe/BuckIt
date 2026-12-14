import { Readable } from "node:stream";
import { redactStringSecrets } from "@buckit/logger";
import { TimeoutError, retryWithBackoff, withTimeout, type TelemetryRegistry } from "@buckit/telemetry";
import {
  PROVIDER_CAPABILITIES,
  type ProviderHealthCheckResult,
  type ProviderQuotaResult,
  type StorageProviderContract,
} from "../contract.js";
import type { GoogleDriveCredentials, GoogleDrivePublicConfig } from "../schemas.js";

export interface GoogleDriveTransportResilienceOptions {
  requestTimeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  retryBaseMs?: number | undefined;
  retryMaxMs?: number | undefined;
  metrics?: TelemetryRegistry | undefined;
}

function isTransientDriveError(error: unknown): boolean {
  if (error instanceof TimeoutError) return true;
  if (error instanceof GoogleDriveTransportError) {
    if (error.code === "OAUTH_REVOKED" || error.code === "OAUTH_TOKEN_INVALID" || error.code === "DRIVE_FILE_NOT_FOUND") {
      return false;
    }
    return error.httpStatus === 429 || error.httpStatus >= 500;
  }
  return error instanceof TypeError;
}

import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";

export const GOOGLE_DRIVE_OAUTH_SCOPES = ["https://www.googleapis.com/auth/drive.file"] as const;

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface GoogleOAuthTokens {
  accessToken: string;
  refreshToken?: string | undefined;
  expiresAt?: Date | undefined;
  scope?: string | undefined;
  tokenType?: string | undefined;
}

export interface GoogleDriveAboutInfo {
  emailAddress?: string | undefined;
  permissionId?: string | undefined;
  quotaLimitBytes: bigint | null;
  quotaUsageBytes: bigint | null;
}

export interface GoogleDriveTransport {
  buildAuthorizationUrl(params: {
    oauthConfig: GoogleOAuthConfig;
    state: string;
    codeChallenge: string;
    scopes: readonly string[];
  }): string;
  exchangeCode(params: {
    oauthConfig: GoogleOAuthConfig;
    code: string;
    codeVerifier: string;
  }): Promise<GoogleOAuthTokens>;
  refreshAccessToken(params: {
    oauthConfig: GoogleOAuthConfig;
    refreshToken: string;
  }): Promise<GoogleOAuthTokens>;
  revokeToken(params: { oauthConfig: GoogleOAuthConfig; token: string }): Promise<void>;
  getDriveAbout(params: {
    accessToken: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveAboutInfo>;
}

export interface GoogleDriveUploadResult {
  fileId: string;
  sizeBytes: bigint;
  md5Checksum?: string | undefined;
}

export interface GoogleDriveDownloadResult {
  stream: Readable;
  contentLength?: bigint | undefined;
  contentType?: string | undefined;
}

export interface GoogleDriveDataTransport {
  uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string | undefined;
    stream: Readable;
    knownLength?: bigint | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveUploadResult>;
  downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint } | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveDownloadResult>;
  deleteFile(params: {
    accessToken: string;
    fileId: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void>;
}

export class GoogleDriveTransportError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: string, httpStatus: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "GoogleDriveTransportError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function parseRetryAfterSeconds(headerValue: string | null): number {
  if (!headerValue) {
    return 60;
  }
  const asInt = Number.parseInt(headerValue.trim(), 10);
  if (Number.isFinite(asInt) && asInt > 0) {
    return Math.min(asInt, 3600);
  }
  const asDateMs = Date.parse(headerValue);
  if (Number.isFinite(asDateMs)) {
    const diffSec = Math.ceil((asDateMs - Date.now()) / 1000);
    if (diffSec > 0) {
      return Math.min(diffSec, 3600);
    }
  }
  return 60;
}

function parseOptionalBigInt(value: unknown): bigint | null {
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.floor(value));
  }
  return null;
}

export class DefaultGoogleDriveTransport implements GoogleDriveTransport, GoogleDriveDataTransport {
  private readonly resilience: GoogleDriveTransportResilienceOptions;

  constructor(resilience: GoogleDriveTransportResilienceOptions = {}) {
    this.resilience = resilience;
  }

  buildAuthorizationUrl(params: {
    oauthConfig: GoogleOAuthConfig;
    state: string;
    codeChallenge: string;
    scopes: readonly string[];
  }): string {
    const client = new OAuth2Client(
      params.oauthConfig.clientId,
      params.oauthConfig.clientSecret,
      params.oauthConfig.redirectUri,
    );

    return client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: true,
      scope: [...params.scopes],
      state: params.state,
      code_challenge: params.codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });
  }

  async exchangeCode(params: {
    oauthConfig: GoogleOAuthConfig;
    code: string;
    codeVerifier: string;
  }): Promise<GoogleOAuthTokens> {
    const client = new OAuth2Client(
      params.oauthConfig.clientId,
      params.oauthConfig.clientSecret,
      params.oauthConfig.redirectUri,
    );

    const { tokens } = await client.getToken({
      code: params.code,
      codeVerifier: params.codeVerifier,
      redirect_uri: params.oauthConfig.redirectUri,
    });

    if (!tokens.access_token) {
      throw new GoogleDriveTransportError(
        "OAUTH_TOKEN_MISSING",
        502,
        "Google OAuth response did not include an access token",
      );
    }

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? undefined,
      expiresAt: typeof tokens.expiry_date === "number" ? new Date(tokens.expiry_date) : undefined,
      scope: tokens.scope ?? undefined,
      tokenType: tokens.token_type ?? undefined,
    };
  }

  async refreshAccessToken(params: {
    oauthConfig: GoogleOAuthConfig;
    refreshToken: string;
  }): Promise<GoogleOAuthTokens> {
    const client = new OAuth2Client(
      params.oauthConfig.clientId,
      params.oauthConfig.clientSecret,
      params.oauthConfig.redirectUri,
    );
    client.setCredentials({ refresh_token: params.refreshToken });

    try {
      const { credentials } = await client.refreshAccessToken();
      if (!credentials.access_token) {
        throw new GoogleDriveTransportError(
          "OAUTH_REFRESH_FAILED",
          502,
          "Google OAuth refresh did not return an access token",
        );
      }

      return {
        accessToken: credentials.access_token,
        refreshToken: credentials.refresh_token ?? params.refreshToken,
        expiresAt:
          typeof credentials.expiry_date === "number"
            ? new Date(credentials.expiry_date)
            : undefined,
        scope: credentials.scope ?? undefined,
        tokenType: credentials.token_type ?? undefined,
      };
    } catch (error) {
      if (error instanceof GoogleDriveTransportError) {
        throw error;
      }
      const message = redactStringSecrets(error instanceof Error ? error.message : String(error));
      const isRevoked = /invalid_grant|revoked|expired/i.test(message);
      throw new GoogleDriveTransportError(
        isRevoked ? "OAUTH_REVOKED" : "OAUTH_REFRESH_FAILED",
        isRevoked ? 401 : 502,
        isRevoked ? "Google OAuth refresh token was revoked or expired" : "OAuth refresh failed",
      );
    }
  }

  async revokeToken(params: { oauthConfig: GoogleOAuthConfig; token: string }): Promise<void> {
    const client = new OAuth2Client(
      params.oauthConfig.clientId,
      params.oauthConfig.clientSecret,
      params.oauthConfig.redirectUri,
    );
    await client.revokeToken(params.token);
  }

  async getDriveAbout(params: {
    accessToken: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveAboutInfo> {
    const url =
      "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId),storageQuota(limit,usage)";
    const timeoutMs = this.resilience.requestTimeoutMs ?? 5000;
    const response = await retryWithBackoff(
      () =>
        withTimeout(
          async (signal) => {
            const res = await fetch(url, {
              method: "GET",
              headers: { authorization: `Bearer ${params.accessToken}` },
              signal,
            });
            if (!res.ok) {
              if (res.status === 429) {
                const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get("retry-after"));
                throw new GoogleDriveTransportError(
                  "RATE_LIMITED",
                  429,
                  `Google Drive rate limit exceeded (retry after ${retryAfterSeconds}s)`,
                  retryAfterSeconds,
                );
              }
              throw new GoogleDriveTransportError(
                res.status === 401 ? "OAUTH_TOKEN_INVALID" : "DRIVE_API_ERROR",
                res.status,
                `Google Drive about API returned HTTP ${res.status}`,
              );
            }
            return res;
          },
          timeoutMs,
          "gdrive.getAbout",
          params.abortSignal,
        ),
      {
        operation: "gdrive.getAbout",
        maxAttempts: this.resilience.maxRetries ?? 3,
        baseDelayMs: this.resilience.retryBaseMs ?? 150,
        maxDelayMs: this.resilience.retryMaxMs ?? 3000,
        shouldRetry: isTransientDriveError,
        getDelayOverrideMs: (err) =>
          err instanceof GoogleDriveTransportError && err.retryAfterSeconds !== undefined
            ? err.retryAfterSeconds * 1000
            : undefined,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.resilience.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "getAbout", providerType: "GOOGLE_DRIVE" },
          );
        },
      },
    );

    const body = (await response.json()) as {
      user?: { emailAddress?: string; permissionId?: string };
      storageQuota?: { limit?: string; usage?: string };
    };

    return {
      emailAddress: body.user?.emailAddress,
      permissionId: body.user?.permissionId,
      quotaLimitBytes: parseOptionalBigInt(body.storageQuota?.limit),
      quotaUsageBytes: parseOptionalBigInt(body.storageQuota?.usage),
    };
  }

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string | undefined;
    stream: Readable;
    knownLength?: bigint | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveUploadResult> {
    const mimeType = params.mimeType ?? "application/octet-stream";
    const initHeaders: Record<string, string> = {
      authorization: `Bearer ${params.accessToken}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": mimeType,
    };
    if (params.knownLength !== undefined) {
      initHeaders["x-upload-content-length"] = params.knownLength.toString();
    }

    const initResponse = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,md5Checksum",
      {
        method: "POST",
        headers: initHeaders,
        body: JSON.stringify({ name: params.name, mimeType }),
        ...(params.abortSignal ? { signal: params.abortSignal } : {}),
      },
    );

    if (!initResponse.ok) {
      if (initResponse.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(initResponse.headers.get("retry-after"));
        throw new GoogleDriveTransportError(
          "RATE_LIMITED",
          429,
          `Google Drive rate limit exceeded (retry after ${retryAfterSeconds}s)`,
          retryAfterSeconds,
        );
      }
      throw new GoogleDriveTransportError(
        initResponse.status === 401 ? "OAUTH_TOKEN_INVALID" : "DRIVE_UPLOAD_INIT_ERROR",
        initResponse.status,
        `Google Drive upload init returned HTTP ${initResponse.status}`,
      );
    }

    const sessionUri = initResponse.headers.get("location");
    if (!sessionUri) {
      throw new GoogleDriveTransportError(
        "DRIVE_UPLOAD_SESSION_MISSING",
        502,
        "Google Drive resumable upload response did not include Location header",
      );
    }

    const uploadHeaders: Record<string, string> = {
      "content-type": mimeType,
    };
    if (params.knownLength !== undefined) {
      uploadHeaders["content-length"] = params.knownLength.toString();
    }

    const webBody = Readable.toWeb(params.stream) as unknown as NonNullable<RequestInit["body"]>;
    const uploadResponse = await fetch(sessionUri, {
      method: "PUT",
      headers: uploadHeaders,
      body: webBody,
      duplex: "half",
      ...(params.abortSignal ? { signal: params.abortSignal } : {}),
    });

    if (!uploadResponse.ok) {
      if (uploadResponse.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(uploadResponse.headers.get("retry-after"));
        throw new GoogleDriveTransportError(
          "RATE_LIMITED",
          429,
          `Google Drive rate limit exceeded (retry after ${retryAfterSeconds}s)`,
          retryAfterSeconds,
        );
      }
      throw new GoogleDriveTransportError(
        uploadResponse.status === 401 ? "OAUTH_TOKEN_INVALID" : "DRIVE_UPLOAD_ERROR",
        uploadResponse.status,
        `Google Drive upload stream returned HTTP ${uploadResponse.status}`,
      );
    }

    const body = (await uploadResponse.json()) as {
      id?: string;
      size?: string | number;
      md5Checksum?: string;
    };
    if (!body.id) {
      throw new GoogleDriveTransportError(
        "DRIVE_UPLOAD_INVALID_RESPONSE",
        502,
        "Google Drive upload response did not include file id",
      );
    }

    return {
      fileId: body.id,
      sizeBytes: parseOptionalBigInt(body.size) ?? params.knownLength ?? 0n,
      md5Checksum: body.md5Checksum,
    };
  }

  async downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint } | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<GoogleDriveDownloadResult> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${params.accessToken}`,
    };
    if (params.range) {
      headers["range"] = `bytes=${params.range.start.toString()}-${params.range.end.toString()}`;
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.fileId)}?alt=media`;
    const timeoutMs = this.resilience.requestTimeoutMs ?? 30_000;
    const response = await retryWithBackoff(
      () =>
        withTimeout(
          async (signal) => {
            const res = await fetch(url, { method: "GET", headers, signal });
            if (!res.ok) {
              if (res.status === 429) {
                const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get("retry-after"));
                throw new GoogleDriveTransportError(
                  "RATE_LIMITED",
                  429,
                  `Google Drive rate limit exceeded (retry after ${retryAfterSeconds}s)`,
                  retryAfterSeconds,
                );
              }
              throw new GoogleDriveTransportError(
                res.status === 401
                  ? "OAUTH_TOKEN_INVALID"
                  : res.status === 404
                    ? "DRIVE_FILE_NOT_FOUND"
                    : "DRIVE_DOWNLOAD_ERROR",
                res.status,
                `Google Drive download returned HTTP ${res.status}`,
              );
            }
            return res;
          },
          timeoutMs,
          "gdrive.download",
          params.abortSignal,
        ),
      {
        operation: "gdrive.download",
        maxAttempts: this.resilience.maxRetries ?? 3,
        baseDelayMs: this.resilience.retryBaseMs ?? 150,
        maxDelayMs: this.resilience.retryMaxMs ?? 3000,
        shouldRetry: isTransientDriveError,
        getDelayOverrideMs: (err) =>
          err instanceof GoogleDriveTransportError && err.retryAfterSeconds !== undefined
            ? err.retryAfterSeconds * 1000
            : undefined,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.resilience.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "download", providerType: "GOOGLE_DRIVE" },
          );
        },
      },
    );

    const contentLength = parseOptionalBigInt(response.headers.get("content-length"));
    const contentType = response.headers.get("content-type") ?? undefined;
    const stream = response.body ? Readable.fromWeb(response.body) : Readable.from([]);

    return {
      stream,
      contentLength: contentLength ?? undefined,
      contentType,
    };
  }

  async deleteFile(params: {
    accessToken: string;
    fileId: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void> {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.fileId)}`;
    const timeoutMs = this.resilience.requestTimeoutMs ?? 10_000;
    await retryWithBackoff(
      () =>
        withTimeout(
          async (signal) => {
            const response = await fetch(url, {
              method: "DELETE",
              headers: { authorization: `Bearer ${params.accessToken}` },
              signal,
            });
            if (response.status === 404 || response.ok) {
              return;
            }
            if (response.status === 429) {
              const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
              throw new GoogleDriveTransportError(
                "RATE_LIMITED",
                429,
                `Google Drive rate limit exceeded (retry after ${retryAfterSeconds}s)`,
                retryAfterSeconds,
              );
            }
            throw new GoogleDriveTransportError(
              response.status === 401 ? "OAUTH_TOKEN_INVALID" : "DRIVE_DELETE_ERROR",
              response.status,
              `Google Drive delete returned HTTP ${response.status}`,
            );
          },
          timeoutMs,
          "gdrive.delete",
          params.abortSignal,
        ),
      {
        operation: "gdrive.delete",
        maxAttempts: this.resilience.maxRetries ?? 3,
        baseDelayMs: this.resilience.retryBaseMs ?? 150,
        maxDelayMs: this.resilience.retryMaxMs ?? 3000,
        shouldRetry: isTransientDriveError,
        getDelayOverrideMs: (err) =>
          err instanceof GoogleDriveTransportError && err.retryAfterSeconds !== undefined
            ? err.retryAfterSeconds * 1000
            : undefined,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.resilience.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "delete", providerType: "GOOGLE_DRIVE" },
          );
        },
      },
    );
  }
}

export function computeQuotaResult(
  about: GoogleDriveAboutInfo,
  syncedAt: Date,
): ProviderQuotaResult {
  const totalBytes = about.quotaLimitBytes;
  const usedBytes = about.quotaUsageBytes;
  const availableBytes =
    totalBytes !== null && usedBytes !== null
      ? totalBytes > usedBytes
        ? totalBytes - usedBytes
        : 0n
      : null;

  return {
    supported: true,
    totalBytes,
    usedBytes,
    availableBytes,
    syncedAt,
  };
}

function sanitizeDriveError(error: unknown, credentials: GoogleDriveCredentials): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactStringSecrets(raw)
    .replaceAll(credentials.accessToken, "[REDACTED]")
    .replaceAll(credentials.refreshToken, "[REDACTED]");
}

export class GoogleDriveProviderAdapter implements StorageProviderContract<
  GoogleDrivePublicConfig,
  GoogleDriveCredentials
> {
  readonly providerType = "GOOGLE_DRIVE" as const;
  readonly capabilities = PROVIDER_CAPABILITIES.GOOGLE_DRIVE;
  private readonly transport: GoogleDriveTransport;

  constructor(transport: GoogleDriveTransport = new DefaultGoogleDriveTransport()) {
    this.transport = transport;
  }

  async checkHealth(context: {
    config: GoogleDrivePublicConfig;
    credentials: GoogleDriveCredentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderHealthCheckResult> {
    const startedAt = performance.now();
    const checkedAt = new Date();

    try {
      const about = await this.transport.getDriveAbout({
        accessToken: context.credentials.accessToken,
        abortSignal: context.abortSignal,
      });

      return {
        healthy: true,
        status: "CONNECTED",
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        quota: computeQuotaResult(about, checkedAt),
      };
    } catch (error) {
      const code =
        error instanceof GoogleDriveTransportError ? error.code : "GOOGLE_DRIVE_HEALTH_FAILED";
      const retryAfterSeconds =
        error instanceof GoogleDriveTransportError ? error.retryAfterSeconds : undefined;
      const nextStatus = code === "RATE_LIMITED" ? ("DEGRADED" as const) : ("ERROR" as const);
      return {
        healthy: false,
        status: nextStatus,
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        errorCode: code,
        errorMessage: sanitizeDriveError(error, context.credentials),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        quota: {
          supported: true,
          totalBytes: null,
          usedBytes: null,
          availableBytes: null,
          syncedAt: checkedAt,
        },
      };
    }
  }

  async getQuota(context: {
    config: GoogleDrivePublicConfig;
    credentials: GoogleDriveCredentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderQuotaResult> {
    const syncedAt = new Date();
    const about = await this.transport.getDriveAbout({
      accessToken: context.credentials.accessToken,
      abortSignal: context.abortSignal,
    });
    return computeQuotaResult(about, syncedAt);
  }
}
