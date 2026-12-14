import { redirect } from "next/navigation";
import { DashboardShell } from "@/components/layout/dashboard-shell";
import { requireDashboardContext } from "@/lib/management-server";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const context = await requireDashboardContext();
  if (!context.activeOrg) {
    redirect("/onboarding");
  }

  return (
    <DashboardShell
      user={context.me.user}
      organizations={context.me.organizations}
      activeOrg={context.activeOrg}
      projects={context.projects}
      activeProjectId={context.activeProject?.id ?? null}
    >
      {children}
    </DashboardShell>
  );
}
