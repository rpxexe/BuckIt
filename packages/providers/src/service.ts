import { randomUUID } from "node:crypto";
import {
  decryptJsonCredential,
  encryptJsonCredential,
  generatePkcePair,
  rotateEnvelopeKey,
  sha256Hex,
  type KeyManagementProvider,
} from "@buckit/crypto";
import {
  PERMISSIONS,
  Prisma,
  type BuckItPrismaClient,
  type ProviderConnectionStatus,
  type ProviderType,
  type QuotaConfidence,
  type StorageProviderConnection,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  ForbiddenError,
  IdentityError,
  MembershipRepository,
  NotFoundError,
  ProjectRepository,
  auditActorFields,
  isPrismaUniqueViolation,
  requireActiveOrgMembership,
  runInTransaction,
  uuidSchema,
  validateInput,
  type AuthenticatedActor,
} from "@buckit/identity";
import { redactStringSecrets, type BuckItLogger } from "@buckit/logger";
import type { AlertService, TelemetryRegistry } from "@buckit/telemetry";
import { ValidationError } from "@buckit/identity";
import { z } from "zod";
import { AwsS3ProviderAdapter } from "./adapters/aws-s3.js";
import { CloudflareR2ProviderAdapter } from "./adapters/cloudflare-r2.js";
import {
  GOOGLE_DRIVE_OAUTH_SCOPES,
  GoogleDriveProviderAdapter,
  GoogleDriveTransportError,
  computeQuotaResult,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
} from "./adapters/google-drive.js";
import { MinioProviderAdapter } from "./adapters/minio.js";
import {
  S3CompatibleProviderAdapter,
  type BaseS3ProviderAdapter,
  type S3HealthTransport,
} from "./adapters/s3-compatible.js";
import {
  PROVIDER_CAPABILITIES,
  isS3ProviderType,
  type ProviderCapabilities,
  type S3ProviderType,
} from "./contract.js";
import { DEFAULT_QUOTA_STALE_AFTER_SECONDS, evaluateQuotaSnapshot } from "./quota.js";
import { ProviderConnectionRepository, ProviderOAuthStateRepository } from "./repository.js";
import {
  SsrfBlockedError,
  resolveAndValidateEndpointHost,
  type DnsLookupFn,
} from "./ssrf.js";
import {
  buildAwsS3Endpoint,
  buildCloudflareR2Endpoint,
  completeGoogleDriveOAuthInputSchema,
  createAwsS3InputSchema,
  createCloudflareR2InputSchema,
  createMinioInputSchema,
  createS3CompatibleInputSchema,
  googleDriveCredentialsSchema,
  googleDrivePublicConfigSchema,
  maskSecretPreview,
  s3CredentialsSchema,
  s3PublicConfigSchema,
  startGoogleDriveOAuthInputSchema,
  validateProviderInput,
  type S3ChecksumMode,
} from "./schemas.js";

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

const oauthVerifierEnvelopePayloadSchema = z.object({
  codeVerifier: z.string().min(1),
});

export interface SanitizedProviderConnection {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  providerType: ProviderType;
  status: ProviderConnectionStatus;
  publicConfig: Record<string, unknown>;
  capabilities: ProviderCapabilities;
  encryptionKeyId: string | null;
  tokenExpiresAt: Date | null;
  quotaTotalBytes: string | null;
  quotaUsedBytes: string | null;
  quotaAvailableBytes: string | null;
  quotaSyncedAt: Date | null;
  quotaConfidence: QuotaConfidence;
  quotaIsStale: boolean;
  quotaObservationAgeSeconds: number | null;
  quotaIsGuaranteed: false;
  quotaDisclaimer: string;
  reservedBytes: string;
  rateLimitedUntil: Date | null;
  consecutiveFailures: number;
  lastHealthCheckAt: Date | null;
  lastHealthStatus: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class ProviderConfigurationError extends IdentityError {
  constructor(message: string) {
    super("PROVIDER_NOT_CONFIGURED", 503, message);
    this.name = "ProviderConfigurationError";
  }
}

export class ProviderOperationError extends IdentityError {
  readonly retryAfterSeconds: number | undefined;

  constructor(code: string, httpStatus: number, message: string, retryAfterSeconds?: number) {
    super(code, httpStatus, message);
    this.name = "ProviderOperationError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function toSanitizedConnection(
  row: StorageProviderConnection,
  staleAfterSeconds = DEFAULT_QUOTA_STALE_AFTER_SECONDS,
  now = new Date(),
): SanitizedProviderConnection {
  const publicConfig =
    row.publicConfig && typeof row.publicConfig === "object" && !Array.isArray(row.publicConfig)
      ? (row.publicConfig as Record<string, unknown>)
      : {};

  const evaluated = evaluateQuotaSnapshot({
    providerType: row.providerType,
    status: row.status,
    quotaTotalBytes: row.quotaTotalBytes,
    quotaUsedBytes: row.quotaUsedBytes,
    quotaAvailableBytes: row.quotaAvailableBytes,
    reservedBytes: row.reservedBytes,
    quotaSyncedAt: row.quotaSyncedAt,
    rateLimitedUntil: row.rateLimitedUntil,
    staleAfterSeconds,
    now,
  });

  return {
    id: row.id,
    organizationId: row.organizationId,
    projectId: row.projectId,
    name: row.name,
    providerType: row.providerType,
    status: row.status,
    publicConfig,
    capabilities: PROVIDER_CAPABILITIES[row.providerType],
    encryptionKeyId: row.encryptionKeyId,
    tokenExpiresAt: row.tokenExpiresAt,
    quotaTotalBytes: row.quotaTotalBytes !== null ? row.quotaTotalBytes.toString() : null,
    quotaUsedBytes: row.quotaUsedBytes !== null ? row.quotaUsedBytes.toString() : null,
    quotaAvailableBytes:
      row.quotaAvailableBytes !== null ? row.quotaAvailableBytes.toString() : null,
    quotaSyncedAt: row.quotaSyncedAt,
    quotaConfidence: evaluated.confidence,
    quotaIsStale: evaluated.isStale,
    quotaObservationAgeSeconds: evaluated.ageSeconds,
    quotaIsGuaranteed: false,
    quotaDisclaimer: evaluated.disclaimer,
    reservedBytes: row.reservedBytes.toString(),
    rateLimitedUntil: row.rateLimitedUntil,
    consecutiveFailures: row.consecutiveFailures,
    lastHealthCheckAt: row.lastHealthCheckAt,
    lastHealthStatus: row.lastHealthStatus,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    createdById: row.createdById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function connectionAad(organizationId: string, connectionId: string): string {
  return `provider-conn:${organizationId}:${connectionId}`;
}

function oauthStateAad(organizationId: string, stateHash: string): string {
  return `oauth-state:${organizationId}:${stateHash}`;
}

export interface ProviderConnectionServiceDeps {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  logger: BuckItLogger;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  s3Transport?: S3HealthTransport | undefined;
  connectionRepo?: ProviderConnectionRepository | undefined;
  oauthStateRepo?: ProviderOAuthStateRepository | undefined;
  membershipRepo?: MembershipRepository | undefined;
  projectRepo?: ProjectRepository | undefined;
  auditRepo?: AuditEventRepository | undefined;
  allowPrivateEndpoints?: boolean | undefined;
  dnsLookup?: DnsLookupFn | undefined;
  alerts?: AlertService | undefined;
  metrics?: TelemetryRegistry | undefined;
}

export class ProviderConnectionService {
  private readonly prisma: BuckItPrismaClient;
  private readonly kms: KeyManagementProvider;
  private readonly logger: BuckItLogger;
  private readonly googleOAuthConfig: GoogleOAuthConfig | undefined;
  private readonly googleAdapter: GoogleDriveProviderAdapter;
  private readonly googleTransport: GoogleDriveTransport | undefined;
  private readonly s3Adapters: Readonly<Record<S3ProviderType, BaseS3ProviderAdapter>>;
  private readonly connectionRepo: ProviderConnectionRepository;
  private readonly oauthStateRepo: ProviderOAuthStateRepository;
  private readonly membershipRepo: MembershipRepository;
  private readonly projectRepo: ProjectRepository;
  private readonly auditRepo: AuditEventRepository;
  private readonly allowPrivateEndpoints: boolean;
  private readonly dnsLookup?: DnsLookupFn | undefined;
  private readonly alerts?: AlertService | undefined;
  private readonly metrics?: TelemetryRegistry | undefined;

  constructor(deps: ProviderConnectionServiceDeps) {
    this.prisma = deps.prisma;
    this.kms = deps.kms;
    this.logger = deps.logger;
    this.googleOAuthConfig = deps.googleOAuthConfig;
    this.googleTransport = deps.googleTransport;
    this.googleAdapter = new GoogleDriveProviderAdapter(deps.googleTransport);
    this.s3Adapters = {
      S3_COMPATIBLE: new S3CompatibleProviderAdapter(deps.s3Transport),
      AWS_S3: new AwsS3ProviderAdapter(deps.s3Transport),
      CLOUDFLARE_R2: new CloudflareR2ProviderAdapter(deps.s3Transport),
      MINIO: new MinioProviderAdapter(deps.s3Transport),
    };
    this.connectionRepo = deps.connectionRepo ?? new ProviderConnectionRepository();
    this.oauthStateRepo = deps.oauthStateRepo ?? new ProviderOAuthStateRepository();
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
    this.allowPrivateEndpoints = deps.allowPrivateEndpoints ?? false;
    this.dnsLookup = deps.dnsLookup;
    this.alerts = deps.alerts;
    this.metrics = deps.metrics;
  }

  private requireGoogleOAuth(): {
    config: GoogleOAuthConfig;
    transport: GoogleDriveTransport;
  } {
    if (!this.googleOAuthConfig) {
      throw new ProviderConfigurationError("Google Drive OAuth is not configured on this server");
    }
    return {
      config: this.googleOAuthConfig,
      transport: this.googleTransport ?? this.getDefaultGoogleTransport(),
    };
  }

  private getDefaultGoogleTransport(): GoogleDriveTransport {
    // Re-use adapter's transport via a small helper or default import cleanly:
    return (this.googleAdapter as unknown as { transport: GoogleDriveTransport }).transport;
  }

  private async assertOptionalProjectInOrg(
    organizationId: string,
    projectId: string | null | undefined,
  ): Promise<string | null> {
    if (!projectId) {
      return null;
    }
    const project = await this.projectRepo.findById(this.prisma, organizationId, projectId);
    if (!project) {
      throw new NotFoundError("Project not found in organization");
    }
    return project.id;
  }

  async listConnections(
    actor: AuthenticatedActor,
    organizationId: string,
  ): Promise<SanitizedProviderConnection[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_READ,
    );
    const rows = await this.connectionRepo.listByOrganization(this.prisma, context.organizationId);
    return rows.map((row) => toSanitizedConnection(row));
  }

  async getConnection(
    actor: AuthenticatedActor,
    organizationId: string,
    connectionId: string,
  ): Promise<SanitizedProviderConnection> {
    const validId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_READ,
    );
    const row = await this.connectionRepo.findById(this.prisma, context.organizationId, validId);
    if (!row) {
      throw new NotFoundError("Provider connection not found");
    }
    return toSanitizedConnection(row);
  }

  async createS3Connection(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedProviderConnection> {
    const input = validateProviderInput(createS3CompatibleInputSchema, rawInput);
    return this.createS3FamilyConnection("S3_COMPATIBLE", actor, organizationId, {
      name: input.name,
      projectId: input.projectId,
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      forcePathStyle: input.forcePathStyle,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
      checksumMode: input.checksumMode,
      verifyOnCreate: input.verifyOnCreate,
    });
  }

  async createAwsS3Connection(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedProviderConnection> {
    const input = validateProviderInput(createAwsS3InputSchema, rawInput);
    return this.createS3FamilyConnection("AWS_S3", actor, organizationId, {
      name: input.name,
      projectId: input.projectId,
      endpoint: input.endpoint ?? buildAwsS3Endpoint(input.region),
      region: input.region,
      bucket: input.bucket,
      forcePathStyle: input.forcePathStyle,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
      checksumMode: input.checksumMode,
      verifyOnCreate: input.verifyOnCreate,
    });
  }

  async createCloudflareR2Connection(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedProviderConnection> {
    const input = validateProviderInput(createCloudflareR2InputSchema, rawInput);
    const endpoint = input.endpoint ?? buildCloudflareR2Endpoint(input.accountId!);
    return this.createS3FamilyConnection("CLOUDFLARE_R2", actor, organizationId, {
      name: input.name,
      projectId: input.projectId,
      endpoint,
      region: input.region,
      bucket: input.bucket,
      forcePathStyle: input.forcePathStyle,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
      accountId: input.accountId,
      checksumMode: input.checksumMode,
      verifyOnCreate: input.verifyOnCreate,
    });
  }

  async createMinioConnection(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedProviderConnection> {
    const input = validateProviderInput(createMinioInputSchema, rawInput);
    return this.createS3FamilyConnection("MINIO", actor, organizationId, {
      name: input.name,
      projectId: input.projectId,
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      forcePathStyle: input.forcePathStyle,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
      checksumMode: input.checksumMode,
      verifyOnCreate: input.verifyOnCreate,
    });
  }

  private async createS3FamilyConnection(
    providerType: S3ProviderType,
    actor: AuthenticatedActor,
    organizationId: string,
    input: {
      name: string;
      projectId?: string | null | undefined;
      endpoint: string;
      region: string;
      bucket: string;
      forcePathStyle: boolean;
      accessKeyId: string;
      secretAccessKey: string;
      accountId?: string | undefined;
      checksumMode?: S3ChecksumMode | undefined;
      verifyOnCreate: boolean;
    },
  ): Promise<SanitizedProviderConnection> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_CREATE,
    );
    const projectId = await this.assertOptionalProjectInOrg(
      context.organizationId,
      input.projectId,
    );

    const publicConfig = s3PublicConfigSchema.parse({
      endpoint: input.endpoint,
      region: input.region,
      bucket: input.bucket,
      forcePathStyle: input.forcePathStyle,
      accessKeyIdPreview: maskSecretPreview(input.accessKeyId),
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      ...(input.checksumMode !== undefined ? { checksumMode: input.checksumMode } : {}),
    });
    const credentials = s3CredentialsSchema.parse({
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
    });

    try {
      await resolveAndValidateEndpointHost(publicConfig.endpoint, {
        allowPrivateEndpoints: this.allowPrivateEndpoints,
        dnsLookup: this.dnsLookup,
      });
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        this.metrics?.incCounter("buckit_ssrf_blocked_total", "SSRF endpoint blocks", 1, {
          providerType,
        });
        await this.alerts?.emitAlert({
          organizationId: context.organizationId,
          severity: "WARNING",
          category: "SSRF_BLOCKED",
          title: "Blocked unsafe provider endpoint URL",
          message: err.message,
          sourceService: "providers",
          dedupeKey: `ssrf:${context.organizationId}:${err.hostname}`,
          metadata: { providerType, hostname: err.hostname },
        });
        throw new ValidationError(
          [{ path: "endpoint", message: err.message }],
          "Provider endpoint blocked by SSRF protection",
        );
      }
      throw err;
    }

    let status: ProviderConnectionStatus = "CONNECTED";
    let lastHealthCheckAt: Date | null = null;
    let lastHealthStatus: string | null = null;
    let lastErrorCode: string | null = null;
    let lastErrorMessage: string | null = null;
    let consecutiveFailures = 0;
    let rateLimitedUntil: Date | null = null;

    if (input.verifyOnCreate) {
      const health = await this.s3Adapters[providerType].checkHealth({
        config: publicConfig,
        credentials,
      });
      lastHealthCheckAt = health.checkedAt;
      lastHealthStatus = health.healthy ? "ok" : "error";
      if (!health.healthy) {
        status = health.status;
        consecutiveFailures = 1;
        rateLimitedUntil =
          health.status === "DEGRADED" && health.retryAfterSeconds !== undefined
            ? new Date(health.checkedAt.getTime() + health.retryAfterSeconds * 1000)
            : null;
        lastErrorCode = health.errorCode ?? "S3_HEALTH_CHECK_FAILED";
        lastErrorMessage = health.errorMessage ?? "Connection health check failed";
      }
    }

    const connectionId = randomUUID();
    const envelope = await encryptJsonCredential(
      this.kms,
      credentials,
      connectionAad(context.organizationId, connectionId),
    );

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        const row = await this.connectionRepo.create(tx, context.organizationId, {
          id: connectionId,
          projectId,
          name: input.name,
          providerType,
          status,
          publicConfig: publicConfig,
          credentialsEncrypted: envelope,
          encryptionKeyId: envelope.keyId,
          lastHealthCheckAt,
          lastHealthStatus,
          lastErrorCode,
          lastErrorMessage,
          rateLimitedUntil,
          consecutiveFailures,
          createdById: actor.userId,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "provider.created",
          targetType: "storage_provider_connection",
          targetId: row.id,
          metadata: {
            providerType,
            name: row.name,
            endpoint: publicConfig.endpoint,
            bucket: publicConfig.bucket,
            region: publicConfig.region,
            forcePathStyle: publicConfig.forcePathStyle,
            status: row.status,
            encryptionKeyId: envelope.keyId,
          },
        });

        return row;
      });

      return toSanitizedConnection(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("A provider connection with this name already exists");
      }
      throw error;
    }
  }

  async startGoogleDriveOAuth(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<{ authorizationUrl: string; expiresAt: Date }> {
    const input = validateProviderInput(startGoogleDriveOAuthInputSchema, rawInput);
    const { config, transport } = this.requireGoogleOAuth();

    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_CREATE,
    );
    const projectId = await this.assertOptionalProjectInOrg(
      context.organizationId,
      input.projectId,
    );

    const pkce = generatePkcePair();
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);
    const verifierEnvelope = await encryptJsonCredential(
      this.kms,
      { codeVerifier: pkce.codeVerifier },
      oauthStateAad(context.organizationId, pkce.stateHash),
    );

    await runInTransaction(this.prisma, async (tx) => {
      await this.oauthStateRepo.create(tx, {
        stateHash: pkce.stateHash,
        organizationId: context.organizationId,
        projectId,
        connectionName: input.name,
        codeVerifierEncrypted: verifierEnvelope,
        createdById: actor.userId,
        expiresAt,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "provider.oauth_initiated",
        targetType: "storage_provider_connection",
        targetId: pkce.stateHash,
        metadata: {
          providerType: "GOOGLE_DRIVE",
          connectionName: input.name,
        },
      });
    });

    const authorizationUrl = transport.buildAuthorizationUrl({
      oauthConfig: config,
      state: pkce.state,
      codeChallenge: pkce.codeChallenge,
      scopes: GOOGLE_DRIVE_OAUTH_SCOPES,
    });

    return { authorizationUrl, expiresAt };
  }

  async completeGoogleDriveOAuth(
    actor: AuthenticatedActor,
    rawInput: unknown,
    expectedOrganizationId?: string,
  ): Promise<SanitizedProviderConnection> {
    const input = validateProviderInput(completeGoogleDriveOAuthInputSchema, rawInput);
    const validExpectedOrgId =
      expectedOrganizationId !== undefined
        ? validateInput(uuidSchema, expectedOrganizationId)
        : undefined;
    const { config, transport } = this.requireGoogleOAuth();
    const stateHash = sha256Hex(input.state);

    const consumed = await this.oauthStateRepo.consumeValidState(this.prisma, {
      stateHash,
      userId: actor.userId,
      organizationId: validExpectedOrgId,
    });

    if (!consumed) {
      throw new ForbiddenError("OAuth state is invalid, expired, or already consumed");
    }

    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      consumed.organizationId,
      PERMISSIONS.PROVIDER_CREATE,
    );

    const { codeVerifier } = await decryptJsonCredential(
      this.kms,
      consumed.codeVerifierEncrypted,
      oauthStateAad(context.organizationId, stateHash),
      oauthVerifierEnvelopePayloadSchema,
    );

    const tokens = await transport.exchangeCode({
      oauthConfig: config,
      code: input.code,
      codeVerifier,
    });

    if (!tokens.refreshToken) {
      throw new ProviderOperationError(
        "OAUTH_REFRESH_TOKEN_MISSING",
        400,
        "Google OAuth did not issue a refresh token; revoke app consent and reconnect",
      );
    }

    const now = new Date();
    const about = await transport.getDriveAbout({ accessToken: tokens.accessToken });
    const quota = computeQuotaResult(about, now);

    const publicConfig = googleDrivePublicConfigSchema.parse({
      googleAccountEmail: about.emailAddress,
      googleAccountSub: about.permissionId,
      scopes: tokens.scope
        ? tokens.scope.split(" ").filter(Boolean)
        : [...GOOGLE_DRIVE_OAUTH_SCOPES],
    });
    const credentials = googleDriveCredentialsSchema.parse({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      scope: tokens.scope,
      tokenType: tokens.tokenType,
    });

    const connectionId = randomUUID();
    const envelope = await encryptJsonCredential(
      this.kms,
      credentials,
      connectionAad(context.organizationId, connectionId),
    );

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        const row = await this.connectionRepo.create(tx, context.organizationId, {
          id: connectionId,
          projectId: consumed.projectId,
          name: consumed.connectionName,
          providerType: "GOOGLE_DRIVE",
          status: "CONNECTED",
          publicConfig: publicConfig,
          credentialsEncrypted: envelope,
          encryptionKeyId: envelope.keyId,
          tokenExpiresAt: tokens.expiresAt ?? null,
          quotaTotalBytes: quota.supported ? quota.totalBytes : null,
          quotaUsedBytes: quota.supported ? quota.usedBytes : null,
          quotaAvailableBytes: quota.supported ? quota.availableBytes : null,
          quotaSyncedAt: now,
          quotaConfidence: "HIGH",
          lastHealthCheckAt: now,
          lastHealthStatus: "ok",
          createdById: actor.userId,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "provider.connected",
          targetType: "storage_provider_connection",
          targetId: row.id,
          metadata: {
            providerType: "GOOGLE_DRIVE",
            name: row.name,
            googleAccountEmail: publicConfig.googleAccountEmail,
            encryptionKeyId: envelope.keyId,
          },
        });

        return row;
      });

      return toSanitizedConnection(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("A provider connection with this name already exists");
      }
      throw error;
    }
  }

  async refreshGoogleDriveToken(
    actor: AuthenticatedActor,
    organizationId: string,
    connectionId: string,
  ): Promise<SanitizedProviderConnection> {
    const validId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_UPDATE,
    );

    const row = await this.connectionRepo.findById(this.prisma, context.organizationId, validId);
    if (!row) {
      throw new NotFoundError("Provider connection not found");
    }
    if (row.providerType !== "GOOGLE_DRIVE") {
      throw new ProviderOperationError(
        "UNSUPPORTED_PROVIDER_OPERATION",
        400,
        "OAuth token refresh is only supported for Google Drive connections",
      );
    }
    if (row.status === "DISCONNECTED" || !row.credentialsEncrypted) {
      throw new ConflictError("Provider connection is disconnected");
    }

    const updated = await this.performGoogleDriveRefresh(actor, row);
    return toSanitizedConnection(updated);
  }

  private async performGoogleDriveRefresh(
    actor: AuthenticatedActor | null,
    row: StorageProviderConnection,
  ): Promise<StorageProviderConnection> {
    const { config, transport } = this.requireGoogleOAuth();
    const aad = connectionAad(row.organizationId, row.id);
    const creds = await decryptJsonCredential(
      this.kms,
      row.credentialsEncrypted,
      aad,
      googleDriveCredentialsSchema,
    );

    const auditActor = actor
      ? auditActorFields(actor)
      : {
          actorUserId: null,
          actorSessionId: null,
          ipAddress: null,
          userAgent: "buckit-worker",
          requestId: null,
        };

    try {
      const refreshed = await transport.refreshAccessToken({
        oauthConfig: config,
        refreshToken: creds.refreshToken,
      });

      const nextCreds = googleDriveCredentialsSchema.parse({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? creds.refreshToken,
        scope: refreshed.scope ?? creds.scope,
        tokenType: refreshed.tokenType ?? creds.tokenType,
      });

      const envelope = await encryptJsonCredential(this.kms, nextCreds, aad);

      return await runInTransaction(this.prisma, async (tx) => {
        const saved = await this.connectionRepo.update(tx, row.organizationId, row.id, {
          credentialsEncrypted: envelope,
          encryptionKeyId: envelope.keyId,
          tokenExpiresAt: refreshed.expiresAt ?? null,
          status: "CONNECTED",
          consecutiveFailures: 0,
          rateLimitedUntil: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        });

        await this.auditRepo.record(tx, {
          ...auditActor,
          organizationId: row.organizationId,
          action: "provider.token_refreshed",
          targetType: "storage_provider_connection",
          targetId: row.id,
          metadata: {
            providerType: "GOOGLE_DRIVE",
            encryptionKeyId: envelope.keyId,
          },
        });

        return saved;
      });
    } catch (error) {
      const code = error instanceof GoogleDriveTransportError ? error.code : "OAUTH_REFRESH_FAILED";
      const safeMessage = redactStringSecrets(
        error instanceof Error ? error.message : "OAuth refresh failed",
      )
        .replaceAll(creds.accessToken, "[REDACTED]")
        .replaceAll(creds.refreshToken, "[REDACTED]");

      const isRevoked = code === "OAUTH_REVOKED" || code === "OAUTH_TOKEN_INVALID";

      await runInTransaction(this.prisma, async (tx) => {
        await this.connectionRepo.update(tx, row.organizationId, row.id, {
          status: isRevoked ? "ERROR" : "DEGRADED",
          quotaConfidence: isRevoked ? "UNKNOWN" : "LOW",
          consecutiveFailures: row.consecutiveFailures + 1,
          lastErrorCode: code,
          lastErrorMessage: safeMessage,
        });

        await this.auditRepo.record(tx, {
          ...auditActor,
          organizationId: row.organizationId,
          action: "provider.auth_error",
          targetType: "storage_provider_connection",
          targetId: row.id,
          metadata: { errorCode: code },
        });
      });

      if (isRevoked) {
        await this.alerts?.emitAlert({
          organizationId: row.organizationId,
          severity: "CRITICAL",
          category: "OAUTH_REVOKED",
          title: "Google Drive OAuth authorization revoked",
          message: `Connection ${row.id} (${row.name}) requires re-authorization (${code}).`,
          sourceService: "providers",
          dedupeKey: `oauth-revoked:${row.id}`,
          metadata: { connectionId: row.id, providerType: row.providerType, errorCode: code },
        });
      }

      if (error instanceof GoogleDriveTransportError) {
        throw new ProviderOperationError(
          error.code,
          error.httpStatus,
          safeMessage,
          error.retryAfterSeconds,
        );
      }
      throw error;
    }
  }

  private async runGoogleDriveHealthSync(
    actor: AuthenticatedActor | null,
    initialRow: StorageProviderConnection,
    now = new Date(),
  ) {
    let row = initialRow;
    const isExpiringSoon =
      row.tokenExpiresAt !== null &&
      row.tokenExpiresAt.getTime() <= now.getTime() + TOKEN_REFRESH_BUFFER_MS;
    if (isExpiringSoon) {
      row = await this.performGoogleDriveRefresh(actor, row);
    }

    const activeRow = row;
    const aad = connectionAad(activeRow.organizationId, activeRow.id);
    const publicConfig = googleDrivePublicConfigSchema.parse(activeRow.publicConfig);
    const creds = await decryptJsonCredential(
      this.kms,
      activeRow.credentialsEncrypted,
      aad,
      googleDriveCredentialsSchema,
    );
    const health = await this.googleAdapter.checkHealth({
      config: publicConfig,
      credentials: creds,
    });

    const isRateLimited = health.errorCode === "RATE_LIMITED";
    const isAuthError =
      health.errorCode === "OAUTH_TOKEN_INVALID" || health.errorCode === "OAUTH_REVOKED";
    const nextFailures = health.healthy ? 0 : activeRow.consecutiveFailures + 1;
    const nextStatus: ProviderConnectionStatus = health.healthy
      ? "CONNECTED"
      : isAuthError
        ? "ERROR"
        : isRateLimited
          ? "DEGRADED"
          : nextFailures >= 3
            ? "ERROR"
            : "DEGRADED";

    const rateLimitedUntil =
      isRateLimited && health.retryAfterSeconds !== undefined
        ? new Date(health.checkedAt.getTime() + health.retryAfterSeconds * 1000)
        : health.healthy
          ? null
          : activeRow.rateLimitedUntil;

    const nextConfidence: QuotaConfidence = health.healthy
      ? "HIGH"
      : isAuthError
        ? "UNKNOWN"
        : isRateLimited
          ? "LOW"
          : activeRow.quotaConfidence;

    const auditActor = actor
      ? auditActorFields(actor)
      : {
          actorUserId: null,
          actorSessionId: null,
          ipAddress: null,
          userAgent: "buckit-worker",
          requestId: null,
        };

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const updated = await this.connectionRepo.update(tx, activeRow.organizationId, activeRow.id, {
        status: nextStatus,
        quotaConfidence: nextConfidence,
        rateLimitedUntil,
        consecutiveFailures: nextFailures,
        lastHealthCheckAt: health.checkedAt,
        lastHealthStatus: health.healthy ? "ok" : "error",
        lastErrorCode: health.errorCode ?? null,
        lastErrorMessage: health.errorMessage ?? null,
        ...(health.healthy && health.quota.supported
          ? {
              quotaTotalBytes: health.quota.totalBytes,
              quotaUsedBytes: health.quota.usedBytes,
              quotaAvailableBytes: health.quota.availableBytes,
              quotaSyncedAt: health.quota.syncedAt,
            }
          : {}),
      });

      await this.auditRepo.record(tx, {
        ...auditActor,
        organizationId: activeRow.organizationId,
        action: "provider.health_checked",
        targetType: "storage_provider_connection",
        targetId: activeRow.id,
        metadata: {
          providerType: activeRow.providerType,
          healthy: health.healthy,
          latencyMs: health.latencyMs,
          errorCode: health.errorCode ?? null,
          retryAfterSeconds: health.retryAfterSeconds ?? null,
        },
      });

      return updated;
    });

    if (isAuthError) {
      await this.alerts?.emitAlert({
        organizationId: activeRow.organizationId,
        severity: "CRITICAL",
        category: "OAUTH_REVOKED",
        title: "Google Drive OAuth token rejected",
        message: `Connection ${activeRow.id} (${activeRow.name}) failed health check with ${health.errorCode}.`,
        sourceService: "providers",
        dedupeKey: `oauth-revoked:${activeRow.id}`,
        metadata: {
          connectionId: activeRow.id,
          providerType: activeRow.providerType,
          errorCode: health.errorCode,
        },
      });
    }

    return { saved, health };
  }

  /**
   * Background refresh entry point used by Inngest jobs (no browser session actor).
   * Throws ProviderOperationError on rate limits / OAuth revocation so Inngest can classify
   * RetryAfterError vs NonRetriableError accurately.
   */
  async systemRefreshDriveAccount(params: {
    organizationId: string;
    connectionId: string;
    now?: Date | undefined;
  }): Promise<{
    skipped: boolean;
    reason?: string | undefined;
    connection?: SanitizedProviderConnection | undefined;
  }> {
    const row = await this.connectionRepo.findById(
      this.prisma,
      params.organizationId,
      params.connectionId,
    );
    if (!row) {
      return { skipped: true, reason: "CONNECTION_NOT_FOUND" };
    }
    if (row.providerType !== "GOOGLE_DRIVE") {
      return { skipped: true, reason: "NOT_GOOGLE_DRIVE" };
    }
    if (row.status === "DISCONNECTED" || !row.credentialsEncrypted) {
      return { skipped: true, reason: "DISCONNECTED" };
    }

    const { saved, health } = await this.runGoogleDriveHealthSync(null, row, params.now);
    if (!health.healthy) {
      const httpStatus =
        health.errorCode === "RATE_LIMITED"
          ? 429
          : health.errorCode === "OAUTH_TOKEN_INVALID" || health.errorCode === "OAUTH_REVOKED"
            ? 401
            : 502;
      throw new ProviderOperationError(
        health.errorCode ?? "GOOGLE_DRIVE_HEALTH_FAILED",
        httpStatus,
        health.errorMessage ?? "Google Drive health check failed",
        health.retryAfterSeconds,
      );
    }

    return {
      skipped: false,
      connection: toSanitizedConnection(saved),
    };
  }

  async findDriveConnectionsNeedingRefresh(
    options: {
      now?: Date | undefined;
      staleThresholdMs?: number | undefined;
      limit?: number | undefined;
    } = {},
  ): Promise<Array<{ id: string; organizationId: string }>> {
    const now = options.now ?? new Date();
    const staleBefore = new Date(now.getTime() - (options.staleThresholdMs ?? 30 * 60 * 1000));
    const tokenExpiringBefore = new Date(now.getTime() + 10 * 60 * 1000);

    return this.prisma.storageProviderConnection.findMany({
      where: {
        providerType: "GOOGLE_DRIVE",
        status: { in: ["CONNECTED", "DEGRADED"] },
        AND: [
          {
            OR: [{ rateLimitedUntil: null }, { rateLimitedUntil: { lte: now } }],
          },
          {
            OR: [
              { quotaSyncedAt: null },
              { quotaSyncedAt: { lte: staleBefore } },
              { tokenExpiresAt: { lte: tokenExpiringBefore } },
            ],
          },
        ],
      },
      select: {
        id: true,
        organizationId: true,
      },
      take: options.limit ?? 100,
      orderBy: { quotaSyncedAt: "asc" },
    });
  }

  async checkProviderHealth(
    actor: AuthenticatedActor,
    organizationId: string,
    connectionId: string,
  ): Promise<{
    connection: SanitizedProviderConnection;
    healthy: boolean;
    latencyMs: number;
    quota:
      | {
          supported: true;
          totalBytes: string | null;
          usedBytes: string | null;
          availableBytes: string | null;
        }
      | { supported: false; reason: string };
  }> {
    const validId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_UPDATE,
    );

    const row = await this.connectionRepo.findById(this.prisma, context.organizationId, validId);
    if (!row) {
      throw new NotFoundError("Provider connection not found");
    }
    if (row.status === "DISCONNECTED" || !row.credentialsEncrypted) {
      throw new ConflictError("Provider connection is disconnected");
    }

    if (row.providerType === "GOOGLE_DRIVE") {
      const { saved, health } = await this.runGoogleDriveHealthSync(actor, row);

      return {
        connection: toSanitizedConnection(saved),
        healthy: health.healthy,
        latencyMs: health.latencyMs,
        quota: health.quota.supported
          ? {
              supported: true,
              totalBytes:
                health.quota.totalBytes !== null ? health.quota.totalBytes.toString() : null,
              usedBytes: health.quota.usedBytes !== null ? health.quota.usedBytes.toString() : null,
              availableBytes:
                health.quota.availableBytes !== null
                  ? health.quota.availableBytes.toString()
                  : null,
            }
          : health.quota,
      };
    }

    if (!isS3ProviderType(row.providerType)) {
      const unsupportedType: string = row.providerType;
      throw new ProviderConfigurationError(`Unsupported provider type: ${unsupportedType}`);
    }

    const s3Row = row;
    const providerType = row.providerType;
    const aad = connectionAad(s3Row.organizationId, s3Row.id);
    const publicConfig = s3PublicConfigSchema.parse(s3Row.publicConfig);
    const creds = await decryptJsonCredential(
      this.kms,
      s3Row.credentialsEncrypted,
      aad,
      s3CredentialsSchema,
    );
    const health = await this.s3Adapters[providerType].checkHealth({
      config: publicConfig,
      credentials: creds,
    });
    const nextFailures = health.healthy ? 0 : s3Row.consecutiveFailures + 1;
    const rateLimitedUntil =
      health.status === "DEGRADED" && health.retryAfterSeconds !== undefined
        ? new Date(health.checkedAt.getTime() + health.retryAfterSeconds * 1000)
        : health.healthy
          ? null
          : s3Row.rateLimitedUntil;

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const updated = await this.connectionRepo.update(tx, s3Row.organizationId, s3Row.id, {
        status: health.status,
        consecutiveFailures: nextFailures,
        rateLimitedUntil,
        lastHealthCheckAt: health.checkedAt,
        lastHealthStatus: health.healthy ? "ok" : "error",
        lastErrorCode: health.errorCode ?? null,
        lastErrorMessage: health.errorMessage ?? null,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: s3Row.organizationId,
        action: "provider.health_checked",
        targetType: "storage_provider_connection",
        targetId: s3Row.id,
        metadata: {
          providerType: s3Row.providerType,
          healthy: health.healthy,
          latencyMs: health.latencyMs,
          errorCode: health.errorCode ?? null,
          retryAfterSeconds: health.retryAfterSeconds ?? null,
        },
      });

      return updated;
    });

    return {
      connection: toSanitizedConnection(saved),
      healthy: health.healthy,
      latencyMs: health.latencyMs,
      quota: health.quota.supported
        ? {
            supported: true,
            totalBytes:
              health.quota.totalBytes !== null ? health.quota.totalBytes.toString() : null,
            usedBytes: health.quota.usedBytes !== null ? health.quota.usedBytes.toString() : null,
            availableBytes:
              health.quota.availableBytes !== null ? health.quota.availableBytes.toString() : null,
          }
        : health.quota,
    };
  }

  async rotateConnectionKey(
    actor: AuthenticatedActor,
    organizationId: string,
    connectionId: string,
  ): Promise<SanitizedProviderConnection> {
    const validId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_UPDATE,
    );

    const row = await this.connectionRepo.findById(this.prisma, context.organizationId, validId);
    if (!row) {
      throw new NotFoundError("Provider connection not found");
    }
    if (row.status === "DISCONNECTED" || !row.credentialsEncrypted) {
      throw new ConflictError("Cannot rotate key for a disconnected provider");
    }

    const rotatedEnvelope = await rotateEnvelopeKey(
      this.kms,
      row.credentialsEncrypted,
      connectionAad(row.organizationId, row.id),
    );

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const updated = await this.connectionRepo.update(tx, row.organizationId, row.id, {
        credentialsEncrypted: rotatedEnvelope,
        encryptionKeyId: rotatedEnvelope.keyId,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: row.organizationId,
        action: "provider.key_rotated",
        targetType: "storage_provider_connection",
        targetId: row.id,
        metadata: {
          previousKeyId: row.encryptionKeyId,
          activeKeyId: rotatedEnvelope.keyId,
        },
      });

      return updated;
    });

    return toSanitizedConnection(saved);
  }

  async disconnectConnection(
    actor: AuthenticatedActor,
    organizationId: string,
    connectionId: string,
  ): Promise<SanitizedProviderConnection> {
    const validId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROVIDER_DELETE,
    );

    const row = await this.connectionRepo.findById(this.prisma, context.organizationId, validId);
    if (!row) {
      throw new NotFoundError("Provider connection not found");
    }

    if (row.providerType === "GOOGLE_DRIVE" && row.credentialsEncrypted && this.googleOAuthConfig) {
      try {
        const creds = await decryptJsonCredential(
          this.kms,
          row.credentialsEncrypted,
          connectionAad(row.organizationId, row.id),
          googleDriveCredentialsSchema,
        );
        const { config, transport } = this.requireGoogleOAuth();
        await transport.revokeToken({ oauthConfig: config, token: creds.refreshToken });
      } catch (error) {
        this.logger.warn(
          { err: error, organizationId: row.organizationId, connectionId: row.id },
          "best-effort Google OAuth token revocation failed during disconnect",
        );
      }
    }

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const updated = await this.connectionRepo.update(tx, row.organizationId, row.id, {
        status: "DISCONNECTED",
        quotaConfidence: "UNKNOWN",
        rateLimitedUntil: null,
        consecutiveFailures: 0,
        credentialsEncrypted: Prisma.DbNull,
        encryptionKeyId: null,
        tokenExpiresAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: row.organizationId,
        action: "provider.disconnected",
        targetType: "storage_provider_connection",
        targetId: row.id,
        metadata: {
          providerType: row.providerType,
          name: row.name,
        },
      });

      return updated;
    });

    return toSanitizedConnection(saved);
  }
}
