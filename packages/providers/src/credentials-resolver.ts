import {
  decryptJsonCredential,
  encryptJsonCredential,
  type KeyManagementProvider,
} from "@buckit/crypto";
import type { BuckItPrismaClient, StorageProviderConnection } from "@buckit/db";
import { ConflictError } from "@buckit/identity";
import {
  DefaultGoogleDriveTransport,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
} from "./adapters/google-drive.js";
import { isS3ProviderType, type S3ProviderType } from "./contract.js";
import {
  googleDriveCredentialsSchema,
  googleDrivePublicConfigSchema,
  s3CredentialsSchema,
  s3PublicConfigSchema,
  type GoogleDriveCredentials,
  type GoogleDrivePublicConfig,
  type S3Credentials,
  type S3PublicConfig,
} from "./schemas.js";

const DATA_PLANE_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export type ResolvedProviderRuntime =
  | {
      providerType: "GOOGLE_DRIVE";
      connection: StorageProviderConnection;
      config: GoogleDrivePublicConfig;
      credentials: GoogleDriveCredentials;
    }
  | {
      providerType: S3ProviderType;
      connection: StorageProviderConnection;
      config: S3PublicConfig;
      credentials: S3Credentials;
    };

export interface ProviderCredentialResolverDeps {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
}

export class ProviderCredentialResolver {
  private readonly prisma: BuckItPrismaClient;
  private readonly kms: KeyManagementProvider;
  private readonly googleOAuthConfig: GoogleOAuthConfig | undefined;
  private readonly googleTransport: GoogleDriveTransport;

  constructor(deps: ProviderCredentialResolverDeps) {
    this.prisma = deps.prisma;
    this.kms = deps.kms;
    this.googleOAuthConfig = deps.googleOAuthConfig;
    this.googleTransport = deps.googleTransport ?? new DefaultGoogleDriveTransport();
  }

  async resolve(
    connection: StorageProviderConnection,
    options?: { forceRefresh?: boolean | undefined; now?: Date | undefined },
  ): Promise<ResolvedProviderRuntime> {
    if (connection.status === "DISCONNECTED" || connection.status === "PENDING_OAUTH") {
      throw new ConflictError(`Provider connection '${connection.name}' is not connected`);
    }
    if (!connection.credentialsEncrypted) {
      throw new ConflictError(`Provider connection '${connection.name}' has no stored credentials`);
    }

    const aad = `provider-conn:${connection.organizationId}:${connection.id}`;

    if (isS3ProviderType(connection.providerType)) {
      const config = s3PublicConfigSchema.parse(connection.publicConfig);
      const credentials = await decryptJsonCredential(
        this.kms,
        connection.credentialsEncrypted,
        aad,
        s3CredentialsSchema,
      );
      return {
        providerType: connection.providerType,
        connection,
        config,
        credentials,
      };
    }

    const config = googleDrivePublicConfigSchema.parse(connection.publicConfig);
    let credentials = await decryptJsonCredential(
      this.kms,
      connection.credentialsEncrypted,
      aad,
      googleDriveCredentialsSchema,
    );

    const now = options?.now ?? new Date();
    const isExpiringSoon =
      connection.tokenExpiresAt !== null &&
      connection.tokenExpiresAt.getTime() <= now.getTime() + DATA_PLANE_REFRESH_BUFFER_MS;

    if ((options?.forceRefresh || isExpiringSoon) && this.googleOAuthConfig) {
      const refreshed = await this.googleTransport.refreshAccessToken({
        oauthConfig: this.googleOAuthConfig,
        refreshToken: credentials.refreshToken,
      });

      credentials = googleDriveCredentialsSchema.parse({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? credentials.refreshToken,
        scope: refreshed.scope ?? credentials.scope,
        tokenType: refreshed.tokenType ?? credentials.tokenType,
      });

      const envelope = await encryptJsonCredential(this.kms, credentials, aad);
      const updated = await this.prisma.storageProviderConnection.update({
        where: {
          id_organizationId: {
            id: connection.id,
            organizationId: connection.organizationId,
          },
        },
        data: {
          credentialsEncrypted: envelope,
          encryptionKeyId: envelope.keyId,
          tokenExpiresAt: refreshed.expiresAt ?? null,
          status: "CONNECTED",
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      return {
        providerType: "GOOGLE_DRIVE",
        connection: updated,
        config,
        credentials,
      };
    }

    return {
      providerType: "GOOGLE_DRIVE",
      connection,
      config,
      credentials,
    };
  }
}
