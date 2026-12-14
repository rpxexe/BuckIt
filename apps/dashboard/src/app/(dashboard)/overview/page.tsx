import { OverviewPanel } from "@/components/overview/overview-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type {
  AuditEventDto,
  BucketDto,
  ProviderConnectionDto,
  S3AccessKeyDto,
  StoragePolicyDto,
  StoragePoolDto,
} from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function OverviewPage() {
  const { activeOrg, activeProject } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);
  const projectQuery = activeProject ? `?projectId=${encodeURIComponent(activeProject.id)}` : "";

  const [providersRes, poolsRes, policiesRes, bucketsRes, keysRes, auditRes] = await Promise.all([
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
    fetchManagementApiServer<{ pools: StoragePoolDto[] }>(`/api/v1/orgs/${orgEncoded}/pools`),
    fetchManagementApiServer<{ policies: StoragePolicyDto[] }>(
      `/api/v1/orgs/${orgEncoded}/storage-policies${projectQuery}`,
    ),
    fetchManagementApiServer<{ buckets: BucketDto[] }>(
      `/api/v1/orgs/${orgEncoded}/buckets${projectQuery}`,
    ),
    fetchManagementApiServer<{ accessKeys: S3AccessKeyDto[] }>(
      `/api/v1/orgs/${orgEncoded}/access-keys${projectQuery}`,
    ),
    fetchManagementApiServer<{ events: AuditEventDto[] }>(
      `/api/v1/orgs/${orgEncoded}/audit-events?limit=10`,
    ),
  ]);

  const providers = (providersRes.data?.providers ?? []).filter((p) =>
    activeProject ? p.projectId === null || p.projectId === activeProject.id : true,
  );
  const pools = (poolsRes.data?.pools ?? []).filter((pool) =>
    activeProject ? pool.projectId === null || pool.projectId === activeProject.id : true,
  );

  return (
    <OverviewPanel
      orgName={activeOrg.name}
      providers={providers}
      pools={pools}
      policies={policiesRes.data?.policies ?? []}
      buckets={bucketsRes.data?.buckets ?? []}
      accessKeys={keysRes.data?.accessKeys ?? []}
      recentEvents={auditRes.data?.events ?? []}
    />
  );
}
