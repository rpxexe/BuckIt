import { SettingsPanel } from "@/components/settings/settings-panel";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type { OrgMemberDto, SessionDto } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const { me, activeOrg } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);

  const [membersRes, sessionsRes] = await Promise.all([
    fetchManagementApiServer<{ members: OrgMemberDto[] }>(`/api/v1/orgs/${orgEncoded}/members`),
    fetchManagementApiServer<{ sessions: SessionDto[] }>("/api/v1/sessions"),
  ]);

  return (
    <SettingsPanel
      key={activeOrg.id}
      user={me.user}
      activeOrg={activeOrg}
      initialMembers={membersRes.data?.members ?? []}
      initialSessions={sessionsRes.data?.sessions ?? []}
    />
  );
}
