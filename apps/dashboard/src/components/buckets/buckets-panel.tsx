"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Database, Plus, Trash2 } from "lucide-react";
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
import { EmptyState } from "@/components/ui/state-views";
import { formatRelativeTime, statusBadgeVariant } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type BucketDto,
  type ProjectDto,
  type RoleKey,
  type StoragePolicyDto,
} from "@/lib/types";

export function BucketsPanel({
  orgId,
  roleKey,
  projects,
  activeProjectId,
  initialBuckets,
  policies,
}: {
  orgId: string;
  roleKey: RoleKey;
  projects: ProjectDto[];
  activeProjectId: string | null;
  initialBuckets: BucketDto[];
  policies: StoragePolicyDto[];
}) {
  const router = useRouter();
  const [buckets, setBuckets] = React.useState<BucketDto[]>(initialBuckets);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [bucketName, setBucketName] = React.useState("");
  const [projectId, setProjectId] = React.useState(activeProjectId ?? projects[0]?.id ?? "");
  const [policyId, setPolicyId] = React.useState<string>("__ORG_DEFAULT__");
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState<BucketDto | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const canCreate = hasPermission(roleKey, "bucket:create");
  const canUpdate = hasPermission(roleKey, "bucket:update");
  const canDelete = hasPermission(roleKey, "bucket:delete");

  const visibleBuckets = buckets.filter((b) =>
    activeProjectId ? b.projectId === activeProjectId : true,
  );

  async function handleCreateBucket(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!projectId) return;
    setBusyId("create");
    setFeedback(null);
    try {
      const res = await managementClient.createBucket(orgId, {
        name: bucketName.trim().toLowerCase(),
        projectId,
        defaultStoragePolicyId: policyId === "__ORG_DEFAULT__" ? null : policyId,
      });
      setBuckets((prev) => [...prev, res.bucket]);
      setBucketName("");
      setCreateOpen(false);
      setFeedback({ type: "success", text: `Created bucket "${res.bucket.name}".` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed creating bucket",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleChangePolicy(bucketId: string, nextPolicyValue: string) {
    setBusyId(bucketId);
    setFeedback(null);
    try {
      const res = await managementClient.updateBucket(orgId, bucketId, {
        defaultStoragePolicyId: nextPolicyValue === "__ORG_DEFAULT__" ? null : nextPolicyValue,
      });
      setBuckets((prev) => prev.map((b) => (b.id === bucketId ? res.bucket : b)));
      setFeedback({
        type: "success",
        text: `Updated placement policy for "${res.bucket.name}". Existing objects remain readable from their manifests.`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating bucket policy",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteBucket() {
    if (!confirmDelete) return;
    setBusyId(confirmDelete.id);
    setFeedback(null);
    try {
      await managementClient.deleteBucket(orgId, confirmDelete.id);
      setBuckets((prev) => prev.filter((b) => b.id !== confirmDelete.id));
      setConfirmDelete(null);
      setFeedback({ type: "success", text: "Bucket deleted." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed deleting bucket",
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">S3 Buckets</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Virtual S3 namespaces backed by Drive pools or S3/R2/MinIO policies.
          </p>
        </div>
        {canCreate ? (
          <Button onClick={() => setCreateOpen(true)} disabled={projects.length === 0}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Create Bucket
          </Button>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      {projects.length === 0 ? (
        <EmptyState
          title="Create a project first"
          description="S3 buckets are scoped to projects inside your organization. Create a project from the top bar switcher first."
        />
      ) : visibleBuckets.length === 0 ? (
        <EmptyState
          icon={<Database className="h-5 w-5" aria-hidden="true" />}
          title="No buckets found"
          description="Create an S3 bucket to browse objects, inspect manifests, and serve AWS SigV4 requests."
          action={
            canCreate ? (
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                Create Bucket
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {visibleBuckets.map((bucket) => {
            const proj = projects.find((p) => p.id === bucket.projectId);
            const policy = bucket.defaultStoragePolicyId
              ? policies.find((pl) => pl.id === bucket.defaultStoragePolicyId)
              : undefined;

            return (
              <Card key={bucket.id} className="flex flex-col justify-between">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <CardTitle className="truncate font-mono text-base">{bucket.name}</CardTitle>
                      <CardDescription className="mt-1">
                        Project: {proj?.name ?? bucket.projectId.slice(0, 8)} ·{" "}
                        {formatRelativeTime(bucket.createdAt)}
                      </CardDescription>
                    </div>
                    <Badge variant={statusBadgeVariant(bucket.status)}>{bucket.status}</Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor={`pol-${bucket.id}`} className="text-muted-foreground">
                      Placement Policy
                    </Label>
                    {canUpdate ? (
                      <Select
                        value={bucket.defaultStoragePolicyId ?? "__ORG_DEFAULT__"}
                        onValueChange={(val) => void handleChangePolicy(bucket.id, val)}
                        disabled={busyId === bucket.id}
                      >
                        <SelectTrigger id={`pol-${bucket.id}`} className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__ORG_DEFAULT__">
                            Organization / Project Default
                          </SelectItem>
                          {policies.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.name} ({p.mode})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <p className="text-xs font-medium text-foreground">
                        {policy ? `${policy.name} (${policy.mode})` : "Default policy"}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
                    <Button asChild size="sm" variant="default">
                      <Link href={`/buckets/${encodeURIComponent(bucket.id)}`}>
                        Open Browser
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Link>
                    </Button>
                    {canDelete ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-400 hover:bg-red-950/30"
                        onClick={() => setConfirmDelete(bucket)}
                        aria-label={`Delete bucket ${bucket.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create Bucket Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Virtual S3 Bucket</DialogTitle>
            <DialogDescription>
              Bucket names must be 3–63 lowercase alphanumeric characters or hyphens.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreateBucket(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="bkt-name">Bucket Name</Label>
              <Input
                id="bkt-name"
                required
                minLength={3}
                maxLength={63}
                placeholder="prod-backups-2026"
                value={bucketName}
                onChange={(e) => setBucketName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bkt-proj">Project</Label>
              <Select value={projectId} onValueChange={setProjectId}>
                <SelectTrigger id="bkt-proj">
                  <SelectValue placeholder="Choose project" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bkt-policy">Default Storage Policy</Label>
              <Select value={policyId} onValueChange={setPolicyId}>
                <SelectTrigger id="bkt-policy">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__ORG_DEFAULT__">Organization / Project Default</SelectItem>
                  {policies.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name} ({p.mode})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busyId !== null}>
                Create Bucket
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Bucket Dialog */}
      <Dialog
        open={confirmDelete !== null}
        onOpenChange={(open) => (!open ? setConfirmDelete(null) : undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete bucket &ldquo;{confirmDelete?.name}&rdquo;?</DialogTitle>
            <DialogDescription>
              Only empty buckets can be deleted. Active objects must be deleted first.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busyId !== null}
              onClick={() => void handleDeleteBucket()}
            >
              Delete Bucket
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
