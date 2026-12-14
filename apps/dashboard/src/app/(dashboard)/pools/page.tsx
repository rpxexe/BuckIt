import { PoolsPanel } from "@/components/pools/pools-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { ProviderConnectionDto, StoragePoolDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function PoolsPage() {
  const { activeOrg, projects, activeProject } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);

  const [poolsRes, providersRes] = await Promise.all([
    fetchManagementApiServer<{ pools: StoragePoolDto[] }>(`/api/v1/orgs/${orgEncoded}/pools`),
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
  ]);

  return (
    <PoolsPanel
      key={`${activeOrg.id}:${activeProject?.id ?? "all"}`}
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      projects={projects}
      activeProjectId={activeProject?.id ?? null}
      initialPools={poolsRes.data?.pools ?? []}
      providers={providersRes.data?.providers ?? []}
    />
  );
}
