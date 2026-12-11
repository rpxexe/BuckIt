# BuckIt Authentication & Tenant Isolation Architecture (Phase 2)

## Authentication Choice: `better-auth`

BuckIt uses [`better-auth`](https://www.better-auth.com/) (`^1.7.30`) with `@better-auth/prisma-adapter` backed by PostgreSQL (`@buckit/db`), rather than custom password hashing, custom token signing, or manual session cookie handling.

### Why `better-auth`

- **No custom cryptography**: Uses maintained scrypt password hashing, CSPRNG session tokens, timing-safe comparison, and signed `HttpOnly` cookies.
- **Database-backed session revocation**: Configured with `cookieCache.enabled = false` so revoking a session (`DELETE /api/v1/sessions/:sessionId`) or suspending a user takes effect immediately on the next request.
- **Cookie & CSRF hardening**:
  - `httpOnly: true`, `sameSite: "lax"`, `useSecureCookies: NODE_ENV === "production"`
  - `trustedOrigins` enforced by `better-auth` on `/api/auth/*` and by `management-api` on cookie-authenticated mutations to `/api/v1/*`.
  - Mandatory `AUTH_SECRET` (`>= 32` chars) validated at startup by `@buckit/env`.

## Multi-Tenant Data Model (`packages/db`)

- **Authentication tables** (managed with Prisma & `better-auth`): `users`, `sessions` (includes `active_organization_id`), `accounts`, `verifications`.
- **Tenant & RBAC tables**: `organizations`, `roles` (`OWNER`, `ADMIN`, `MEMBER`, `READONLY`), `memberships` (`@@unique([organizationId, userId])`), `projects` (`@@unique([organizationId, slug])` and `@@unique([id, organizationId])`), and `audit_events`.

## Service-Boundary Organization Scoping (`packages/identity`)

Tenant isolation is enforced **server-side in services and repositories**, never solely in the UI:

1. Every tenant-scoped route resolves the `AuthenticatedActor` from the server-verified session (`resolveActorFromHeaders`) and ignores any client-supplied user/org claims in request bodies.
2. Every organization, membership, project, and audit service call starts with `requireActiveOrgMembership(db, actor, organizationId, requiredPermission)`.
   - Non-members receive `403 ForbiddenError ("Organization access denied")` without leaking whether a foreign organization ID exists.
   - Suspended users and inactive memberships are rejected immediately.
3. `ProjectRepository` requires `organizationId` on every query and mutation using the composite unique key `@@unique([id, organizationId])`, preventing cross-tenant IDOR even if a foreign project UUID is supplied under an authorized organization URL.
4. `MembershipService` enforces role hierarchy (`ADMIN` cannot assign/demote/remove `OWNER`) and **last-owner protection** (`409 ConflictError` when trying to demote or remove the final active `OWNER`), and clears `activeOrganizationId` on removed members' sessions.

## RBAC Permission Matrix

| Role       | `org:read` | `org:update` | `org:delete` | `member:read` | `member:invite/update/remove` | `project:read` | `project:create/update` | `project:delete` | `audit:read` |
| :--------- | :--------: | :----------: | :----------: | :-----------: | :---------------------------: | :------------: | :---------------------: | :--------------: | :----------: |
| `OWNER`    |    Yes     |     Yes      |     Yes      |      Yes      |      Yes (incl. `OWNER`)      |      Yes       |           Yes           |       Yes        |     Yes      |
| `ADMIN`    |    Yes     |     Yes      |      No      |      Yes      |    Yes (non-`OWNER` only)     |      Yes       |           Yes           |       Yes        |     Yes      |
| `MEMBER`   |    Yes     |      No      |      No      |      Yes      |              No               |      Yes       |           Yes           |        No        |      No      |
| `READONLY` |    Yes     |      No      |      No      |      Yes      |              No               |      Yes       |           No            |        No        |      No      |

## Audit Events

Sensitive actions (`user.registered`, `auth.session_created`, `auth.session_deleted`, `organization.created`, `organization.updated`, `session.organization_switched`, `membership.added`, `membership.role_updated`, `membership.removed`, `project.created`, `project.updated`, `project.deleted`, `session.revoked`, `session.revoked_others`) write `audit_events` rows inside the same database transaction where applicable. Metadata passes through `sanitizeAuditMetadata` to redact secrets and connection strings before persistence.
