import { BucketsPanel } from "@/components/buckets/buckets-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { BucketDto, StoragePolicyDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function BucketsPage() {
  const { activeOrg, projects, activeProject } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);
  const projectQuery = activeProject ? `?projectId=${encodeURIComponent(activeProject.id)}` : "";

  const [bucketsRes, policiesRes] = await Promise.all([
    fetchManagementApiServer<{ buckets: BucketDto[] }>(
      `/api/v1/orgs/${orgEncoded}/buckets${projectQuery}`,
    ),
    fetchManagementApiServer<{ policies: StoragePolicyDto[] }>(
      `/api/v1/orgs/${orgEncoded}/storage-policies`,
    ),
  ]);

  return (
    <BucketsPanel
      key={`${activeOrg.id}:${activeProject?.id ?? "all"}`}
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      projects={projects}
      activeProjectId={activeProject?.id ?? null}
      initialBuckets={bucketsRes.data?.buckets ?? []}
      policies={policiesRes.data?.policies ?? []}
    />
  );
}
