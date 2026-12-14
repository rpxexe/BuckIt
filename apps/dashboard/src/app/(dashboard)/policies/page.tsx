import { PoliciesPanel } from "@/components/policies/policies-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { ProviderConnectionDto, StoragePolicyDto, StoragePoolDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const { activeOrg, activeProject } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);
  const projectQuery = activeProject ? `?projectId=${encodeURIComponent(activeProject.id)}` : "";

  const [policiesRes, providersRes, poolsRes] = await Promise.all([
    fetchManagementApiServer<{ policies: StoragePolicyDto[] }>(
      `/api/v1/orgs/${orgEncoded}/storage-policies${projectQuery}`,
    ),
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
    fetchManagementApiServer<{ pools: StoragePoolDto[] }>(`/api/v1/orgs/${orgEncoded}/pools`),
  ]);

  return (
    <PoliciesPanel
      key={`${activeOrg.id}:${activeProject?.id ?? "all"}`}
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      activeProjectId={activeProject?.id ?? null}
      initialPolicies={policiesRes.data?.policies ?? []}
      providers={providersRes.data?.providers ?? []}
      pools={poolsRes.data?.pools ?? []}
    />
  );
}
