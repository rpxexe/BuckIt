"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Ban, Check, Copy, KeyRound, Plus, RefreshCw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { EmptyState } from "@/components/ui/state-views";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, formatRelativeTime, statusBadgeVariant } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type CreatedS3AccessKeyResponseDto,
  type ProjectDto,
  type RoleKey,
  type S3AccessKeyDto,
} from "@/lib/types";

export function AccessKeysPanel({
  orgId,
  roleKey,
  projects,
  activeProjectId,
  initialKeys,
}: {
  orgId: string;
  roleKey: RoleKey;
  projects: ProjectDto[];
  activeProjectId: string | null;
  initialKeys: S3AccessKeyDto[];
}) {
  const router = useRouter();
  const [keys, setKeys] = React.useState<S3AccessKeyDto[]>(initialKeys);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [keyName, setKeyName] = React.useState("");
  const [keyProjectId, setKeyProjectId] = React.useState(activeProjectId ?? "__ORG_WIDE__");
  const [keyRole, setKeyRole] = React.useState<RoleKey>("MEMBER");
  const [expiryDays, setExpiryDays] = React.useState("");

  const [issuedSecret, setIssuedSecret] = React.useState<CreatedS3AccessKeyResponseDto | null>(
    null,
  );
  const [copiedSecret, setCopiedSecret] = React.useState(false);
  const [confirmRevoke, setConfirmRevoke] = React.useState<S3AccessKeyDto | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const canCreate = hasPermission(roleKey, "access_key:create");
  const canRevoke = hasPermission(roleKey, "access_key:revoke");

  const assignableRoles: RoleKey[] =
    roleKey === "OWNER"
      ? ["OWNER", "ADMIN", "MEMBER", "READONLY"]
      : ["ADMIN", "MEMBER", "READONLY"];

  async function handleCreateKey(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusyId("create");
    setFeedback(null);
    setCopiedSecret(false);

    let expiresAt: string | null = null;
    if (expiryDays.trim().length > 0) {
      const days = Number(expiryDays);
      if (Number.isFinite(days) && days > 0) {
        expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
      }
    }

    try {
      const res = await managementClient.createAccessKey(orgId, {
        name: keyName.trim(),
        projectId: keyProjectId === "__ORG_WIDE__" ? null : keyProjectId,
        roleKey: keyRole,
        expiresAt,
      });
      setKeys((prev) => [res.accessKey, ...prev]);
      setCreateOpen(false);
      setKeyName("");
      setExpiryDays("");
      setIssuedSecret(res);
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed issuing S3 access key",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRevokeKey() {
    if (!confirmRevoke) return;
    setBusyId(confirmRevoke.id);
    setFeedback(null);
    try {
      const res = await managementClient.revokeAccessKey(orgId, confirmRevoke.id);
      setKeys((prev) => prev.map((k) => (k.id === confirmRevoke.id ? res.accessKey : k)));
      setConfirmRevoke(null);
      setFeedback({
        type: "success",
        text: `Revoked access key ${res.accessKey.accessKeyId}. Immediate SigV4 rejection is active.`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed revoking access key",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRotateKey(keyId: string) {
    setBusyId(keyId);
    setFeedback(null);
    try {
      const res = await managementClient.rotateAccessKeyEncryption(orgId, keyId);
      setKeys((prev) => prev.map((k) => (k.id === keyId ? res.accessKey : k)));
      setFeedback({
        type: "success",
        text: `Rotated envelope encryption key to ${res.accessKey.encryptionKeyId}.`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed rotating key encryption",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function copySecretValue() {
    if (!issuedSecret) return;
    await navigator.clipboard.writeText(issuedSecret.secretAccessKey);
    setCopiedSecret(true);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">S3 Gateway Access Keys</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Issue scoped AWS Signature Version 4 credentials for S3 SDKs and CLI clients. Secrets
            are shown once at creation time.
          </p>
        </div>
        {canCreate ? (
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Create S3 Access Key
          </Button>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Issued Credentials ({keys.length})</CardTitle>
          <CardDescription>
            Path-style gateway endpoint: <code>http://localhost:3002</code> (region{" "}
            <code>us-east-1</code>).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {keys.length === 0 ? (
            <EmptyState
              icon={<KeyRound className="h-5 w-5" aria-hidden="true" />}
              title="No S3 access keys issued"
              description="Generate a scoped access key pair to connect AWS SDK v3, aws-cli, rclone, or S3 clients."
              action={
                canCreate ? (
                  <Button size="sm" onClick={() => setCreateOpen(true)}>
                    Create Access Key
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Access Key ID</TableHead>
                  <TableHead>Role &amp; Scope</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Last Used</TableHead>
                  <TableHead>Expires</TableHead>
                  {canRevoke ? <TableHead className="text-right">Actions</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.map((item) => {
                  const proj = item.projectId
                    ? projects.find((p) => p.id === item.projectId)
                    : undefined;
                  const isActive = item.status === "ACTIVE";
                  return (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="font-medium text-foreground">{item.name}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          Secret ending ****{item.secretLast4} · KMS {item.encryptionKeyId}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-blue-300">
                        {item.accessKeyId}
                      </TableCell>
                      <TableCell className="space-x-1">
                        <Badge variant="default">{item.roleKey}</Badge>
                        <Badge variant="outline">{proj ? proj.name : "Org-wide"}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={statusBadgeVariant(item.status)}>{item.status}</Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatRelativeTime(item.lastUsedAt)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {item.expiresAt ? formatDateTime(item.expiresAt) : "Never"}
                      </TableCell>
                      {canRevoke ? (
                        <TableCell className="text-right">
                          <div className="inline-flex gap-1">
                            {isActive ? (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={busyId === item.id}
                                  onClick={() => void handleRotateKey(item.id)}
                                  title="Rotate KMS encryption key"
                                >
                                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-red-400 hover:bg-red-950/30"
                                  disabled={busyId === item.id}
                                  onClick={() => setConfirmRevoke(item)}
                                  aria-label={`Revoke ${item.accessKeyId}`}
                                >
                                  <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                                  Revoke
                                </Button>
                              </>
                            ) : (
                              <span className="text-xs text-muted-foreground">Revoked</span>
                            )}
                          </div>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Create Key Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create S3 Access Key</DialogTitle>
            <DialogDescription>
              Scope credentials to a project and RBAC role. The secret key is shown once.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreateKey(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ak-name">Key Label</Label>
              <Input
                id="ak-name"
                required
                minLength={2}
                placeholder="ci-backups-writer"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ak-role">RBAC Role</Label>
                <Select value={keyRole} onValueChange={(v) => setKeyRole(v as RoleKey)}>
                  <SelectTrigger id="ak-role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {assignableRoles.map((r) => (
                      <SelectItem key={r} value={r}>
                        {r}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ak-proj">Project Scope</Label>
                <Select value={keyProjectId} onValueChange={setKeyProjectId}>
                  <SelectTrigger id="ak-proj">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__ORG_WIDE__">Organization-wide</SelectItem>
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ak-exp">Expiration in Days (optional)</Label>
              <Input
                id="ak-exp"
                type="number"
                min={1}
                max={3650}
                placeholder="Leave blank for no expiration"
                value={expiryDays}
                onChange={(e) => setExpiryDays(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busyId !== null}>
                Issue Access Key
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Show-Once Secret Dialog */}
      <Dialog
        open={issuedSecret !== null}
        onOpenChange={(open) => (!open ? setIssuedSecret(null) : undefined)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Save S3 Credentials Now</DialogTitle>
            <DialogDescription>
              This is the only time <code>secretAccessKey</code> will be displayed. Store it in a
              secrets manager before closing this dialog.
            </DialogDescription>
          </DialogHeader>
          {issuedSecret ? (
            <div className="space-y-4">
              <Alert variant="warning">
                <AlertTitle>One-Time Secret Disclosure</AlertTitle>
                <AlertDescription>
                  BuckIt never stores plaintext API secrets after issuance.
                </AlertDescription>
              </Alert>
              <div className="space-y-2 rounded-md border border-border bg-[#070b14] p-3 font-mono text-xs">
                <div>
                  <span className="text-muted-foreground">AWS_ACCESS_KEY_ID: </span>
                  <code className="text-foreground">{issuedSecret.accessKey.accessKeyId}</code>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="break-all">
                    <span className="text-muted-foreground">AWS_SECRET_ACCESS_KEY: </span>
                    <code className="text-blue-300">{issuedSecret.secretAccessKey}</code>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => void copySecretValue()}>
                    {copiedSecret ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    {copiedSecret ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
              <DialogFooter>
                <Button onClick={() => setIssuedSecret(null)}>I Saved the Secret</Button>
              </DialogFooter>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Revoke Confirmation */}
      <Dialog
        open={confirmRevoke !== null}
        onOpenChange={(open) => (!open ? setConfirmRevoke(null) : undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke key {confirmRevoke?.accessKeyId}?</DialogTitle>
            <DialogDescription>
              Any S3 SDK or CLI requests signed with this key will fail immediately with 403
              InvalidAccessKeyId.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmRevoke(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busyId !== null}
              onClick={() => void handleRevokeKey()}
            >
              Revoke Access Key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
