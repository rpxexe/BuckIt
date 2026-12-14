import { redirect } from "next/navigation";
import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { fetchManagementApiServer, getOptionalSessionMe } from "@/lib/management-server";
import type { ProjectDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function OnboardingPage() {
  const { me } = await getOptionalSessionMe();
  if (!me) {
    redirect("/login");
  }

  const activeOrgId = me.session.activeOrganizationId ?? me.organizations[0]?.id ?? null;

  let projects: ProjectDto[] = [];
  if (activeOrgId) {
    const projRes = await fetchManagementApiServer<{ projects: ProjectDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(activeOrgId)}/projects`,
    );
    if (projRes.ok && projRes.data) {
      projects = projRes.data.projects;
    }
  }

  return (
    <OnboardingWizard
      initialOrganizations={me.organizations}
      initialOrgId={activeOrgId}
      initialProjects={projects}
    />
  );
}
