import { ActivityPanel } from "@/components/activity/activity-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import {
  hasPermission,
  type AuditEventDto,
  type BucketDto,
  type ProviderConnectionDto,
  type StoragePoolDto,
} from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function ActivityPage() {
  const { activeOrg } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);
  const canReadAudit = hasPermission(activeOrg.roleKey, "audit:read");

  const [providersRes, poolsRes, bucketsRes, auditRes] = await Promise.all([
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
    fetchManagementApiServer<{ pools: StoragePoolDto[] }>(`/api/v1/orgs/${orgEncoded}/pools`),
    fetchManagementApiServer<{ buckets: BucketDto[] }>(`/api/v1/orgs/${orgEncoded}/buckets`),
    canReadAudit
      ? fetchManagementApiServer<{ events: AuditEventDto[] }>(
          `/api/v1/orgs/${orgEncoded}/audit-events?limit=50`,
        )
      : Promise.resolve({ ok: true, status: 200, data: { events: [] }, errorMessage: null }),
  ]);

  return (
    <ActivityPanel
      orgId={activeOrg.id}
      canReadAudit={canReadAudit}
      providers={providersRes.data?.providers ?? []}
      pools={poolsRes.data?.pools ?? []}
      buckets={bucketsRes.data?.buckets ?? []}
      initialEvents={auditRes.data?.events ?? []}
    />
  );
}
