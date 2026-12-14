"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Laptop, Shield, Trash2, UserPlus } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type OrgMemberDto,
  type OrganizationSummaryDto,
  type RoleKey,
  type SessionDto,
} from "@/lib/types";

export function SettingsPanel({
  user,
  activeOrg,
  initialMembers,
  initialSessions,
}: {
  user: { id: string; name: string; email: string };
  activeOrg: OrganizationSummaryDto;
  initialMembers: OrgMemberDto[];
  initialSessions: SessionDto[];
}) {
  const router = useRouter();
  const [orgName, setOrgName] = React.useState(activeOrg.name);
  const [members, setMembers] = React.useState<OrgMemberDto[]>(initialMembers);
  const [sessions, setSessions] = React.useState<SessionDto[]>(initialSessions);

  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [inviteEmail, setInviteEmail] = React.useState("");
  const [inviteRole, setInviteRole] = React.useState<RoleKey>("MEMBER");
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const canUpdateOrg = hasPermission(activeOrg.roleKey, "org:update");
  const canInviteMember = hasPermission(activeOrg.roleKey, "member:invite");
  const canUpdateMemberRole = hasPermission(activeOrg.roleKey, "member:update_role");
  const canRemoveMember = hasPermission(activeOrg.roleKey, "member:remove");

  async function handleSaveOrgName(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusyKey("org-name");
    setFeedback(null);
    try {
      await managementClient.updateOrganization(activeOrg.id, { name: orgName.trim() });
      setFeedback({ type: "success", text: "Organization settings updated." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating organization",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleInviteMember(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusyKey("invite");
    setFeedback(null);
    try {
      const res = await managementClient.addMember(activeOrg.id, {
        email: inviteEmail.trim(),
        roleKey: inviteRole,
      });
      setMembers((prev) => [...prev, res.member]);
      setInviteOpen(false);
      setInviteEmail("");
      setFeedback({ type: "success", text: `Added ${res.member.user.email} to organization.` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed adding member",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRoleChange(userId: string, roleKey: RoleKey) {
    setBusyKey(`role-${userId}`);
    setFeedback(null);
    try {
      const res = await managementClient.updateMemberRole(activeOrg.id, userId, { roleKey });
      setMembers((prev) => prev.map((m) => (m.userId === userId ? res.member : m)));
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating member role",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveMember(userId: string) {
    setBusyKey(`remove-${userId}`);
    setFeedback(null);
    try {
      await managementClient.removeMember(activeOrg.id, userId);
      setMembers((prev) => prev.filter((m) => m.userId !== userId));
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed removing member",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevokeSession(sessionId: string) {
    setBusyKey(`session-${sessionId}`);
    setFeedback(null);
    try {
      await managementClient.revokeSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setFeedback({ type: "success", text: "Session revoked." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed revoking session",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevokeOthers() {
    setBusyKey("revoke-others");
    setFeedback(null);
    try {
      const res = await managementClient.revokeOtherSessions();
      setSessions((prev) => prev.filter((s) => s.isCurrent));
      setFeedback({
        type: "success",
        text: `Revoked ${res.revokedCount} other active session(s).`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed revoking sessions",
      });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Account &amp; Organization Settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage your profile, active browser sessions, and organization member permissions.
        </p>
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-6 md:grid-cols-2">
        {/* Account Identity */}
        <Card>
          <CardHeader>
            <CardTitle>Signed-In Identity</CardTitle>
            <CardDescription>
              Server-verified session identity and current org role.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex justify-between border-b border-border pb-2">
              <span className="text-muted-foreground">Name</span>
              <span className="font-medium">{user.name}</span>
            </div>
            <div className="flex justify-between border-b border-border pb-2">
              <span className="text-muted-foreground">Email</span>
              <span className="font-mono text-xs">{user.email}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Organization Role</span>
              <Badge variant="default">{activeOrg.roleKey}</Badge>
            </div>
          </CardContent>
        </Card>

        {/* Organization Profile */}
        <Card>
          <CardHeader>
            <CardTitle>Organization Profile</CardTitle>
            <CardDescription>
              Slug: <code>{activeOrg.slug}</code> · ID: <code>{activeOrg.id.slice(0, 12)}</code>
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void handleSaveOrgName(e)} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="settings-org-name">Organization Name</Label>
                <Input
                  id="settings-org-name"
                  required
                  minLength={2}
                  disabled={!canUpdateOrg || busyKey !== null}
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                />
              </div>
              {canUpdateOrg ? (
                <div className="flex justify-end">
                  <Button type="submit" size="sm" disabled={busyKey !== null}>
                    Save Organization Name
                  </Button>
                </div>
              ) : null}
            </form>
          </CardContent>
        </Card>
      </div>

      {/* Organization Members */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-blue-400" aria-hidden="true" />
              Organization Members ({members.length})
            </CardTitle>
            <CardDescription>
              RBAC hierarchy: OWNER &gt; ADMIN &gt; MEMBER &gt; READONLY.
            </CardDescription>
          </div>
          {canInviteMember ? (
            <Button size="sm" onClick={() => setInviteOpen(true)}>
              <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
              Add Member
            </Button>
          ) : null}
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Joined</TableHead>
                {canRemoveMember ? <TableHead className="text-right">Actions</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {members.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <div className="font-medium text-foreground">{m.user.name}</div>
                    <div className="text-xs text-muted-foreground">{m.user.email}</div>
                  </TableCell>
                  <TableCell>
                    {canUpdateMemberRole && m.userId !== user.id ? (
                      <Select
                        value={m.role.key}
                        onValueChange={(val) => void handleRoleChange(m.userId, val as RoleKey)}
                        disabled={busyKey !== null}
                      >
                        <SelectTrigger className="h-7 w-28 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {activeOrg.roleKey === "OWNER" ? (
                            <SelectItem value="OWNER">OWNER</SelectItem>
                          ) : null}
                          <SelectItem value="ADMIN">ADMIN</SelectItem>
                          <SelectItem value="MEMBER">MEMBER</SelectItem>
                          <SelectItem value="READONLY">READONLY</SelectItem>
                        </SelectContent>
                      </Select>
                    ) : (
                      <Badge variant="outline">{m.role.key}</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatDateTime(m.createdAt)}
                  </TableCell>
                  {canRemoveMember ? (
                    <TableCell className="text-right">
                      {m.userId !== user.id ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-400 hover:bg-red-950/30"
                          onClick={() => void handleRemoveMember(m.userId)}
                          aria-label={`Remove member ${m.user.email}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">You</span>
                      )}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Active Browser Sessions */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Laptop className="h-4 w-4 text-blue-400" aria-hidden="true" />
              Active Sessions ({sessions.length})
            </CardTitle>
            <CardDescription>Revoke sessions on lost or untrusted devices.</CardDescription>
          </div>
          {sessions.length > 1 ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => void handleRevokeOthers()}
            >
              Revoke All Other Sessions
            </Button>
          ) : null}
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead>IP Address</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sessions.map((s) => (
                <TableRow key={s.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs">{s.id.slice(0, 12)}</span>
                      {s.isCurrent ? <Badge variant="success">Current</Badge> : null}
                    </div>
                    <p className="max-w-md truncate text-[11px] text-muted-foreground">
                      {s.userAgent ?? "Unknown client"}
                    </p>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{s.ipAddress ?? "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatDateTime(s.expiresAt)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-red-400 hover:bg-red-950/30"
                      disabled={busyKey !== null || s.isCurrent}
                      onClick={() => void handleRevokeSession(s.id)}
                    >
                      {s.isCurrent ? "Active" : "Revoke"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Add Member Dialog */}
      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Organization Member</DialogTitle>
            <DialogDescription>
              Add an existing BuckIt user to {activeOrg.name} with an explicit RBAC role.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleInviteMember(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="invite-email">User Email</Label>
              <Input
                id="invite-email"
                type="email"
                required
                placeholder="engineer@company.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="invite-role">Role</Label>
              <Select value={inviteRole} onValueChange={(v) => setInviteRole(v as RoleKey)}>
                <SelectTrigger id="invite-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {activeOrg.roleKey === "OWNER" ? (
                    <SelectItem value="OWNER">OWNER</SelectItem>
                  ) : null}
                  <SelectItem value="ADMIN">ADMIN</SelectItem>
                  <SelectItem value="MEMBER">MEMBER</SelectItem>
                  <SelectItem value="READONLY">READONLY</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setInviteOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busyKey !== null}>
                Add Member
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
