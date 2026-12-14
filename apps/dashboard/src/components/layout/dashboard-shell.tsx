"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  Building2,
  ChevronRight,
  Database,
  FolderKanban,
  HardDrive,
  KeyRound,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Plus,
  Settings,
  Shield,
  Sparkles,
  X,
} from "lucide-react";
import { BuckItMark } from "@/components/brand/buckit-mark";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import { hasPermission, type OrganizationSummaryDto, type ProjectDto } from "@/lib/types";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  permission?: string;
}

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/overview", label: "Overview", icon: LayoutDashboard },
  { href: "/providers", label: "Providers", icon: HardDrive },
  { href: "/pools", label: "Drive Pools", icon: Layers },
  { href: "/policies", label: "Storage Policies", icon: Shield },
  { href: "/buckets", label: "Buckets & Objects", icon: Database },
  { href: "/access-keys", label: "S3 Access Keys", icon: KeyRound },
  { href: "/activity", label: "Usage & Activity", icon: Activity, permission: "audit:read" },
  { href: "/settings", label: "Account Settings", icon: Settings },
];

export function DashboardShell({
  user,
  organizations,
  activeOrg,
  projects,
  activeProjectId,
  children,
}: {
  user: { id: string; name: string; email: string };
  organizations: OrganizationSummaryDto[];
  activeOrg: OrganizationSummaryDto;
  projects: ProjectDto[];
  activeProjectId: string | null;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [switching, setSwitching] = React.useState(false);
  const [errorBanner, setErrorBanner] = React.useState<string | null>(null);

  const [createOrgOpen, setCreateOrgOpen] = React.useState(false);
  const [newOrgName, setNewOrgName] = React.useState("");
  const [creatingOrg, setCreatingOrg] = React.useState(false);

  const [createProjectOpen, setCreateProjectOpen] = React.useState(false);
  const [newProjectName, setNewProjectName] = React.useState("");
  const [creatingProject, setCreatingProject] = React.useState(false);

  const canCreateProject = hasPermission(activeOrg.roleKey, "project:create");

  async function handleOrgChange(nextOrgId: string) {
    if (nextOrgId === activeOrg.id) return;
    setErrorBanner(null);
    setSwitching(true);
    try {
      await managementClient.switchOrganization(nextOrgId);
      document.cookie = "buckit_project_id=; path=/; max-age=0; samesite=lax";
      router.refresh();
    } catch (err) {
      setErrorBanner(
        err instanceof ManagementApiError ? err.message : "Failed to switch organization",
      );
    } finally {
      setSwitching(false);
    }
  }

  function handleProjectChange(nextProjectId: string) {
    if (nextProjectId === "__ALL__") {
      document.cookie = "buckit_project_id=; path=/; max-age=0; samesite=lax";
    } else {
      document.cookie = `buckit_project_id=${encodeURIComponent(nextProjectId)}; path=/; max-age=2592000; samesite=lax`;
    }
    router.refresh();
  }

  async function handleCreateOrg(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setCreatingOrg(true);
    setErrorBanner(null);
    try {
      const created = await managementClient.createOrganization({ name: newOrgName.trim() });
      await managementClient.switchOrganization(created.organization.id);
      document.cookie = "buckit_project_id=; path=/; max-age=0; samesite=lax";
      setNewOrgName("");
      setCreateOrgOpen(false);
      router.refresh();
    } catch (err) {
      setErrorBanner(
        err instanceof ManagementApiError ? err.message : "Failed to create organization",
      );
    } finally {
      setCreatingOrg(false);
    }
  }

  async function handleCreateProject(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setCreatingProject(true);
    setErrorBanner(null);
    try {
      const created = await managementClient.createProject(activeOrg.id, {
        name: newProjectName.trim(),
      });
      document.cookie = `buckit_project_id=${encodeURIComponent(created.project.id)}; path=/; max-age=2592000; samesite=lax`;
      setNewProjectName("");
      setCreateProjectOpen(false);
      router.refresh();
    } catch (err) {
      setErrorBanner(err instanceof ManagementApiError ? err.message : "Failed to create project");
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleSignOut() {
    try {
      await managementClient.signOut();
    } finally {
      router.push("/login");
      router.refresh();
    }
  }

  const visibleNavItems = NAV_ITEMS.filter(
    (item) => !item.permission || hasPermission(activeOrg.roleKey, item.permission),
  );

  const navContent = (
    <nav aria-label="Primary dashboard navigation" className="flex flex-1 flex-col gap-1 px-3 py-4">
      {visibleNavItems.map((item) => {
        const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
        const Icon = item.icon;
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={() => setMobileMenuOpen(false)}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "group flex items-center justify-between rounded-md px-3 py-2 text-sm font-medium transition-colors",
              isActive
                ? "bg-primary/15 text-blue-300 ring-1 ring-inset ring-blue-500/30"
                : "text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
            )}
          >
            <span className="flex items-center gap-2.5">
              <Icon
                className={cn(
                  "h-4 w-4",
                  isActive ? "text-blue-400" : "text-muted-foreground group-hover:text-foreground",
                )}
                aria-hidden="true"
              />
              {item.label}
            </span>
            {isActive ? <ChevronRight className="h-3.5 w-3.5 text-blue-400" /> : null}
          </Link>
        );
      })}
      <div className="mt-auto border-t border-border pt-4">
        <Link
          href="/onboarding"
          onClick={() => setMobileMenuOpen(false)}
          className="flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
        >
          <Sparkles className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
          Setup Checklist / Onboarding
        </Link>
      </div>
    </nav>
  );

  return (
    <div className="min-h-screen bg-background text-foreground lg:flex">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-border bg-[#090f1d] lg:flex">
        <div className="flex h-16 items-center border-b border-border px-4">
          <Link
            href="/overview"
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          >
            <BuckItMark />
          </Link>
        </div>
        {navContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside
            className="relative z-10 flex w-72 max-w-[85vw] flex-col border-r border-border bg-[#090f1d]"
            aria-label="Mobile navigation"
          >
            <div className="flex h-16 items-center justify-between border-b border-border px-4">
              <BuckItMark />
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            {navContent}
          </aside>
        </div>
      ) : null}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-border bg-[#090f1d]/95 px-4 py-2 backdrop-blur-sm sm:px-6">
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              variant="outline"
              size="icon"
              className="lg:hidden"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu className="h-4 w-4" />
            </Button>

            {/* Organization Switcher */}
            <div className="flex items-center gap-1.5">
              <Building2 className="hidden h-4 w-4 text-blue-400 sm:block" aria-hidden="true" />
              <Select
                value={activeOrg.id}
                onValueChange={(val) => void handleOrgChange(val)}
                disabled={switching}
              >
                <SelectTrigger
                  className="h-8 w-44 text-xs sm:w-52"
                  aria-label="Switch organization"
                >
                  <SelectValue placeholder="Organization" />
                </SelectTrigger>
                <SelectContent>
                  {organizations.map((org) => (
                    <SelectItem key={org.id} value={org.id}>
                      {org.name} ({org.roleKey})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8"
                onClick={() => setCreateOrgOpen(true)}
                title="Create organization"
                aria-label="Create organization"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>

            {/* Project Switcher */}
            <div className="flex items-center gap-1.5">
              <FolderKanban
                className="hidden h-4 w-4 text-muted-foreground sm:block"
                aria-hidden="true"
              />
              <Select value={activeProjectId ?? "__ALL__"} onValueChange={handleProjectChange}>
                <SelectTrigger className="h-8 w-40 text-xs sm:w-44" aria-label="Filter by project">
                  <SelectValue placeholder="All projects" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__ALL__">All projects</SelectItem>
                  {projects.map((proj) => (
                    <SelectItem key={proj.id} value={proj.id}>
                      {proj.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {canCreateProject ? (
                <Button
                  variant="outline"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => setCreateProjectOpen(true)}
                  title="Create project"
                  aria-label="Create project"
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden text-right sm:block">
              <p className="text-xs font-medium text-foreground">{user.name}</p>
              <p className="text-[11px] text-muted-foreground">{user.email}</p>
            </div>
            <Badge variant="default">{activeOrg.roleKey}</Badge>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleSignOut()}
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">Sign out</span>
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
          {errorBanner ? (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{errorBanner}</AlertDescription>
            </Alert>
          ) : null}
          {children}
        </main>
      </div>

      {/* Create Organization Dialog */}
      <Dialog open={createOrgOpen} onOpenChange={setCreateOrgOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Organization</DialogTitle>
            <DialogDescription>
              Create an isolated multi-tenant organization with its own providers, pools, and
              buckets.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreateOrg(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-org-name">Organization Name</Label>
              <Input
                id="new-org-name"
                required
                minLength={2}
                placeholder="Acme Storage"
                value={newOrgName}
                onChange={(e) => setNewOrgName(e.target.value)}
                disabled={creatingOrg}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOrgOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={creatingOrg}>
                {creatingOrg ? "Creating..." : "Create organization"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Project Dialog */}
      <Dialog open={createProjectOpen} onOpenChange={setCreateProjectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Project in {activeOrg.name}</DialogTitle>
            <DialogDescription>
              Projects scope S3 buckets and S3 access keys inside an organization.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreateProject(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-proj-name">Project Name</Label>
              <Input
                id="new-proj-name"
                required
                minLength={2}
                placeholder="production-media"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                disabled={creatingProject}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateProjectOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={creatingProject}>
                {creatingProject ? "Creating..." : "Create project"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
