import { redactStringSecrets } from "@buckit/logger";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import {
  PROVIDER_CAPABILITIES,
  type ProviderHealthCheckResult,
  type ProviderQuotaResult,
  type StorageProviderContract,
} from "../contract.js";
import type { GoogleDriveCredentials, GoogleDrivePublicConfig } from "../schemas.js";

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

export class DefaultGoogleDriveTransport implements GoogleDriveTransport {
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
    const response = await fetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
      },
      signal: params.abortSignal ?? AbortSignal.timeout(5000),
    });

    if (!response.ok) {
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
        response.status === 401 ? "OAUTH_TOKEN_INVALID" : "DRIVE_API_ERROR",
        response.status,
        `Google Drive about API returned HTTP ${response.status}`,
      );
    }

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
