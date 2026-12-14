import { AccessKeysPanel } from "@/components/access-keys/access-keys-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { S3AccessKeyDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function AccessKeysPage() {
  const { activeOrg, projects, activeProject } = await requireDashboardContext();
  const projectQuery = activeProject ? `?projectId=${encodeURIComponent(activeProject.id)}` : "";
  const keysRes = await fetchManagementApiServer<{ accessKeys: S3AccessKeyDto[] }>(
    `/api/v1/orgs/${encodeURIComponent(activeOrg.id)}/access-keys${projectQuery}`,
  );

  return (
    <AccessKeysPanel
      key={`${activeOrg.id}:${activeProject?.id ?? "all"}`}
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      projects={projects}
      activeProjectId={activeProject?.id ?? null}
      initialKeys={keysRes.data?.accessKeys ?? []}
    />
  );
}
