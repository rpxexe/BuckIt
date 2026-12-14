import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getManagementApiBaseUrl } from "@/app/api/[...path]/route";
import type { MeResponseDto, OrganizationSummaryDto, ProjectDto } from "./types";

export interface ServerApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  errorMessage: string | null;
}

export async function fetchManagementApiServer<T>(path: string): Promise<ServerApiResult<T>> {
  const cookieStore = await cookies();
  const serializedCookies = cookieStore
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

  const baseUrl = getManagementApiBaseUrl();
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "GET",
      headers: {
        ...(serializedCookies.length > 0 ? { cookie: serializedCookies } : {}),
        accept: "application/json",
      },
      cache: "no-store",
    });

    const text = await res.text();
    const parsed = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null;
    if (!res.ok) {
      const msg =
        parsed && typeof parsed["message"] === "string"
          ? parsed["message"]
          : `Request failed with status ${res.status}`;
      return {
        ok: false,
        status: res.status,
        data: null,
        errorMessage: msg,
      };
    }

    return {
      ok: true,
      status: res.status,
      data: parsed as T,
      errorMessage: null,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      data: null,
      errorMessage: "Unable to reach management API service",
    };
  }
}

export async function getOptionalSessionMe(): Promise<{
  me: MeResponseDto | null;
  apiError: string | null;
}> {
  const res = await fetchManagementApiServer<MeResponseDto>("/api/v1/me");
  if (!res.ok) {
    if (res.status === 401) {
      return { me: null, apiError: null };
    }
    return { me: null, apiError: res.errorMessage };
  }
  return { me: res.data, apiError: null };
}

export interface DashboardServerContext {
  me: MeResponseDto;
  activeOrg: OrganizationSummaryDto;
  projects: ProjectDto[];
  activeProject: ProjectDto | null;
}

export async function requireDashboardContext(options?: {
  orgId?: string | undefined;
  projectId?: string | undefined;
}): Promise<DashboardServerContext> {
  const res = await fetchManagementApiServer<MeResponseDto>("/api/v1/me");
  if (!res.ok || !res.data) {
    redirect("/login");
  }

  const me = res.data;
  if (me.organizations.length === 0) {
    redirect("/onboarding");
  }

  const requestedOrg = options?.orgId
    ? me.organizations.find((o) => o.id === options.orgId)
    : undefined;
  const sessionOrg = me.session.activeOrganizationId
    ? me.organizations.find((o) => o.id === me.session.activeOrganizationId)
    : undefined;
  const activeOrg = requestedOrg ?? sessionOrg ?? me.organizations[0]!;

  const cookieStore = await cookies();
  const projectCookie = cookieStore.get("buckit_project_id")?.value;
  const effectiveProjectId = options?.projectId ?? (projectCookie || undefined);

  const projectsRes = await fetchManagementApiServer<{ projects: ProjectDto[] }>(
    `/api/v1/orgs/${encodeURIComponent(activeOrg.id)}/projects`,
  );
  const projects = projectsRes.ok && projectsRes.data ? projectsRes.data.projects : [];
  const activeProject = effectiveProjectId
    ? (projects.find((p) => p.id === effectiveProjectId) ?? null)
    : null;

  return {
    me,
    activeOrg,
    projects,
    activeProject,
  };
}
