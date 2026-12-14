import { ProvidersPanel } from "@/components/providers/providers-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { ProviderCapabilitiesDto, ProviderConnectionDto, ProviderType } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function ProvidersPage({
  searchParams,
}: {
  searchParams: Promise<{ oauth?: string; provider?: string; message?: string }>;
}) {
  const [{ activeOrg, projects, activeProject }, params] = await Promise.all([
    requireDashboardContext(),
    searchParams,
  ]);
  const orgEncoded = encodeURIComponent(activeOrg.id);

  const [providersRes, capabilitiesRes] = await Promise.all([
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
    fetchManagementApiServer<{ capabilities: Record<ProviderType, ProviderCapabilitiesDto> }>(
      "/api/v1/providers/capabilities",
    ),
  ]);

  const initialFeedback =
    params.oauth === "success"
      ? {
          type: "success" as const,
          text: params.provider
            ? `Google Drive "${params.provider}" connected successfully.`
            : "Google Drive connected successfully.",
        }
      : params.oauth === "error"
        ? {
            type: "error" as const,
            text: params.message || "Google Drive authorization failed.",
          }
        : null;

  return (
    <ProvidersPanel
      key={`${activeOrg.id}:${activeProject?.id ?? "all"}`}
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      projects={projects}
      activeProjectId={activeProject?.id ?? null}
      initialProviders={providersRes.data?.providers ?? []}
      capabilities={capabilitiesRes.data?.capabilities ?? {}}
      initialFeedback={initialFeedback}
    />
  );
}
