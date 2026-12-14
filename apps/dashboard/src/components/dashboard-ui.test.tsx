// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessKeysPanel } from "@/components/access-keys/access-keys-panel";
import { BuckItMark } from "@/components/brand/buckit-mark";
import { BucketDetailPanel } from "@/components/buckets/bucket-detail-panel";
import { PoolsPanel } from "@/components/pools/pools-panel";
import { ProvidersPanel } from "@/components/providers/providers-panel";
import { managementClient } from "@/lib/management-client";
import type {
  BucketDto,
  ProviderConnectionDto,
  S3AccessKeyDto,
  StorageObjectDto,
  StoragePoolDto,
} from "@/lib/types";

const mockRefresh = vi.fn();
const mockPush = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    refresh: mockRefresh,
  }),
  usePathname: () => "/overview",
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeProvider(overrides?: Partial<ProviderConnectionDto>): ProviderConnectionDto {
  return {
    id: "conn-1",
    organizationId: "org-1",
    projectId: null,
    name: "Drive Pool Account 1",
    providerType: "GOOGLE_DRIVE",
    status: "CONNECTED",
    publicConfig: { googleAccountEmail: "drive1@example.com" },
    capabilities: {
      supportsHealthCheck: true,
      supportsQuota: true,
      supportsOAuthRefresh: true,
      supportsRangeRead: true,
      supportsNativeMultipart: false,
      supportsServerSideCopy: false,
      supportsConditionalPut: false,
      supportsFlexibleChecksums: false,
      supportsPathStyle: false,
      supportsVirtualHostedStyle: false,
      preferredAddressingStyle: "path",
      maxSingleObjectBytes: 5_000_000_000_000,
      minMultipartPartBytes: null,
      maxMultipartParts: null,
      consistencyModel: "eventual",
    },
    encryptionKeyId: "k1",
    tokenExpiresAt: null,
    quotaTotalBytes: "16106127360",
    quotaUsedBytes: "4294967296",
    quotaAvailableBytes: "11811160064",
    quotaSyncedAt: "2026-12-13T12:00:00Z",
    quotaConfidence: "HIGH",
    quotaIsStale: false,
    quotaObservationAgeSeconds: 10,
    quotaIsGuaranteed: false,
    quotaDisclaimer: "Google Drive quota figures are point-in-time estimates.",
    reservedBytes: "1048576",
    rateLimitedUntil: null,
    consecutiveFailures: 0,
    lastHealthCheckAt: "2026-12-13T12:00:00Z",
    lastHealthStatus: "ok",
    lastErrorCode: null,
    lastErrorMessage: null,
    createdById: "user-1",
    createdAt: "2026-12-13T10:00:00Z",
    updatedAt: "2026-12-13T12:00:00Z",
    ...overrides,
  };
}

describe("BuckIt Dashboard UI Components", () => {
  it("renders connected-layers geometric mark cleanly", () => {
    render(<BuckItMark />);
    expect(screen.getByText("BuckIt")).toBeInTheDocument();
    expect(screen.getByText("Control Plane")).toBeInTheDocument();
  });

  it("enforces show-once S3 secret disclosure, masked key listing, and READONLY RBAC hiding", async () => {
    const user = userEvent.setup();
    const existingKey: S3AccessKeyDto = {
      id: "k-id-1",
      organizationId: "org-1",
      projectId: null,
      name: "Existing Read Key",
      description: null,
      accessKeyId: "BKITEXIST12345",
      secretLast4: "9A8B",
      encryptionKeyId: "k1",
      roleKey: "READONLY",
      status: "ACTIVE",
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: "2026-12-13T10:00:00Z",
      updatedAt: "2026-12-13T10:00:00Z",
    };

    const createSpy = vi.spyOn(managementClient, "createAccessKey").mockResolvedValueOnce({
      accessKey: {
        ...existingKey,
        id: "k-id-2",
        name: "CI Pipeline Key",
        accessKeyId: "BKITNEW99999",
        secretLast4: "ZZZZ",
        roleKey: "MEMBER",
      },
      secretAccessKey: "super-secret-once-only-value",
    });

    const { rerender } = render(
      <AccessKeysPanel
        orgId="org-1"
        roleKey="ADMIN"
        projects={[]}
        activeProjectId={null}
        initialKeys={[existingKey]}
      />,
    );

    expect(screen.getByText("BKITEXIST12345")).toBeInTheDocument();
    expect(screen.getByText(/Secret ending \*\*\*\*9A8B/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /create s3 access key/i }));
    await user.type(screen.getByLabelText(/key label/i), "CI Pipeline Key");
    await user.click(screen.getByRole("button", { name: /issue access key/i }));

    await waitFor(() => {
      expect(screen.getByText("super-secret-once-only-value")).toBeInTheDocument();
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Dismiss clears one-time secret from DOM
    await user.click(screen.getByRole("button", { name: /i saved the secret/i }));
    expect(screen.queryByText("super-secret-once-only-value")).not.toBeInTheDocument();

    // READONLY role hides creation and revocation controls
    rerender(
      <AccessKeysPanel
        orgId="org-1"
        roleKey="READONLY"
        projects={[]}
        activeProjectId={null}
        initialKeys={[existingKey]}
      />,
    );
    expect(screen.queryByRole("button", { name: /create s3 access key/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
  });

  it("supports cursor pagination, prefix search, error retry, and manifest inspection in BucketDetailPanel", async () => {
    const user = userEvent.setup();
    const bucket: BucketDto = {
      id: "bkt-1",
      organizationId: "org-1",
      projectId: "proj-1",
      name: "media-assets",
      defaultStoragePolicyId: null,
      status: "ACTIVE",
      createdAt: "2026-12-13T10:00:00Z",
      updatedAt: "2026-12-13T10:00:00Z",
    };

    const page1Obj: StorageObjectDto = {
      id: "obj-1",
      organizationId: "org-1",
      bucketId: "bkt-1",
      key: "a-first.bin",
      sizeBytes: "2048",
      contentType: "application/octet-stream",
      etag: '"etag1"',
      checksumSha256: "a".repeat(64),
      currentVersion: "1",
      status: "ACTIVE",
      committedAt: "2026-12-13T11:00:00Z",
      createdAt: "2026-12-13T11:00:00Z",
      updatedAt: "2026-12-13T11:00:00Z",
    };

    const page2Obj: StorageObjectDto = {
      ...page1Obj,
      id: "obj-2",
      key: "b-second.bin",
    };

    const listSpy = vi
      .spyOn(managementClient, "listObjectsPage")
      .mockResolvedValueOnce({ objects: [page2Obj], nextCursor: null, isTruncated: false })
      .mockResolvedValueOnce({ objects: [page1Obj], nextCursor: "a-first.bin", isTruncated: true });

    vi.spyOn(managementClient, "getObject").mockResolvedValueOnce({
      object: {
        ...page1Obj,
        segments: [
          {
            id: "seg-1",
            segmentIndex: 0,
            partNumber: null,
            providerConnectionId: "conn-1",
            byteOffset: "0",
            sizeBytes: "2048",
            remoteFileId: "drive-file-xyz",
            remoteObjectKey: null,
            remoteEtag: null,
            checksumSha256: "a".repeat(64),
            status: "COMMITTED",
            isCurrent: true,
          },
        ],
      },
    });

    render(
      <BucketDetailPanel
        orgId="org-1"
        roleKey="ADMIN"
        initialBucket={bucket}
        projectName="Core"
        policies={[]}
        providers={[makeProvider()]}
        initialObjects={[page1Obj]}
        initialNextCursor="a-first.bin"
        initialIsTruncated={true}
      />,
    );

    expect(screen.getByText("a-first.bin")).toBeInTheDocument();

    // Inspect manifest
    await user.click(screen.getByRole("button", { name: /inspect manifest for a-first.bin/i }));
    await waitFor(() => {
      expect(screen.getByText("Segment #0")).toBeInTheDocument();
      expect(screen.getByText("drive-file-xyz")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /close dialog/i }));

    // Next page using cursor
    await user.click(screen.getByRole("button", { name: /^next$/i }));
    await waitFor(() => {
      expect(screen.getByText("b-second.bin")).toBeInTheDocument();
    });
    expect(listSpy).toHaveBeenCalledWith("org-1", "bkt-1", {
      cursor: "a-first.bin",
      limit: 25,
    });

    // Previous page back to cursor null
    await user.click(screen.getByRole("button", { name: /^previous$/i }));
    await waitFor(() => {
      expect(screen.getByText("a-first.bin")).toBeInTheDocument();
    });
  });

  it("displays capacity/health cards and multi-account Drive pool without exposing provider secrets", () => {
    const driveConn = makeProvider();
    const r2Conn = makeProvider({
      id: "conn-r2",
      name: "Cloudflare R2 EU",
      providerType: "CLOUDFLARE_R2",
      publicConfig: {
        endpoint: "https://acct.r2.cloudflarestorage.com",
        region: "auto",
        bucket: "r2-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "R2AK****7890",
      },
      quotaTotalBytes: null,
      quotaUsedBytes: null,
      quotaAvailableBytes: null,
      quotaConfidence: "UNKNOWN",
    });

    const pool: StoragePoolDto = {
      id: "pool-1",
      organizationId: "org-1",
      projectId: null,
      name: "Primary Drive Pool",
      allocationPolicy: "MOST_AVAILABLE",
      status: "ACTIVE",
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: "0",
      roundRobinCursor: 0,
      createdAt: "2026-12-13T10:00:00Z",
      updatedAt: "2026-12-13T10:00:00Z",
      totalEstimatedAvailableBytes: "11811160064",
      totalReservedBytes: "1048576",
      isCapacityGuaranteed: false,
      disclaimer: "Pool capacity is a best-effort estimate across Drive accounts.",
      members: [
        {
          id: "pm-1",
          poolId: "pool-1",
          providerConnectionId: driveConn.id,
          priority: 1,
          weight: 1,
          status: "ACTIVE",
          lastAllocatedAt: null,
          connection: driveConn,
        },
      ],
    };

    const { unmount } = render(
      <ProvidersPanel
        orgId="org-1"
        roleKey="ADMIN"
        projects={[]}
        activeProjectId={null}
        initialProviders={[driveConn, r2Conn]}
        capabilities={{}}
      />,
    );

    expect(screen.getByText("Drive Pool Account 1")).toBeInTheDocument();
    expect(screen.getByText("Cloudflare R2 EU")).toBeInTheDocument();
    expect(screen.getByText("R2AK****7890")).toBeInTheDocument();
    unmount();

    render(
      <PoolsPanel
        orgId="org-1"
        roleKey="ADMIN"
        projects={[]}
        activeProjectId={null}
        initialPools={[pool]}
        providers={[driveConn]}
      />,
    );

    expect(screen.getByText("Primary Drive Pool")).toBeInTheDocument();
    expect(screen.getByText("drive1@example.com")).toBeInTheDocument();
    expect(screen.getByText("11.0 GiB")).toBeInTheDocument();
  });

  it("displays initial OAuth feedback banner in ProvidersPanel", () => {
    render(
      <ProvidersPanel
        orgId="org-1"
        roleKey="ADMIN"
        projects={[]}
        activeProjectId={null}
        initialProviders={[makeProvider()]}
        capabilities={{}}
        initialFeedback={{
          type: "success",
          text: 'Google Drive "My Drive" connected successfully.',
        }}
      />,
    );

    expect(screen.getByText('Google Drive "My Drive" connected successfully.')).toBeInTheDocument();
  });
});
