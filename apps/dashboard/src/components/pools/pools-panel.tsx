"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Layers, Pause, Play, Plus, RefreshCw, Trash2, UserPlus } from "lucide-react";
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
import { Progress } from "@/components/ui/progress";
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
import {
  computeUsagePercentage,
  formatBytes,
  formatRelativeTime,
  readConfigString,
  statusBadgeVariant,
} from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type MemberStatus,
  type PoolAllocationPolicy,
  type ProjectDto,
  type ProviderConnectionDto,
  type RoleKey,
  type StoragePoolDto,
} from "@/lib/types";

export function PoolsPanel({
  orgId,
  roleKey,
  projects,
  activeProjectId,
  initialPools,
  providers,
}: {
  orgId: string;
  roleKey: RoleKey;
  projects: ProjectDto[];
  activeProjectId: string | null;
  initialPools: StoragePoolDto[];
  providers: ProviderConnectionDto[];
}) {
  const router = useRouter();
  const [pools, setPools] = React.useState<StoragePoolDto[]>(initialPools);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [poolName, setPoolName] = React.useState("");
  const [poolProjectId, setPoolProjectId] = React.useState(activeProjectId ?? "__ORG_WIDE__");
  const [allocationPolicy, setAllocationPolicy] =
    React.useState<PoolAllocationPolicy>("MOST_AVAILABLE");

  const [addMemberPool, setAddMemberPool] = React.useState<StoragePoolDto | null>(null);
  const [selectedConnId, setSelectedConnId] = React.useState("");
  const [memberPriority, setMemberPriority] = React.useState("100");
  const [memberWeight, setMemberWeight] = React.useState("1");

  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const canCreate = hasPermission(roleKey, "pool:create");
  const canUpdate = hasPermission(roleKey, "pool:update");
  const canDelete = hasPermission(roleKey, "pool:delete");

  const driveProviders = providers.filter(
    (p) => p.providerType === "GOOGLE_DRIVE" && p.status !== "DISCONNECTED",
  );
  const visiblePools = pools.filter((p) =>
    activeProjectId ? p.projectId === null || p.projectId === activeProjectId : true,
  );

  async function handleCreatePool(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusyKey("create-pool");
    setFeedback(null);
    try {
      const res = await managementClient.createPool(orgId, {
        name: poolName.trim(),
        projectId: poolProjectId === "__ORG_WIDE__" ? null : poolProjectId,
        allocationPolicy,
      });
      setPools((prev) => [...prev, res.pool]);
      setPoolName("");
      setCreateOpen(false);
      setFeedback({ type: "success", text: `Created Drive pool "${res.pool.name}".` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed creating pool",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddMember(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!addMemberPool || !selectedConnId) return;
    setBusyKey(`add-member-${addMemberPool.id}`);
    setFeedback(null);
    try {
      const res = await managementClient.addPoolMember(orgId, addMemberPool.id, {
        providerConnectionId: selectedConnId,
        priority: Number(memberPriority) || 100,
        weight: Number(memberWeight) || 1,
      });
      setPools((prev) => prev.map((p) => (p.id === addMemberPool.id ? res.pool : p)));
      setAddMemberPool(null);
      setSelectedConnId("");
      setFeedback({ type: "success", text: "Added Google Drive account to pool." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed adding member to pool",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTogglePoolStatus(pool: StoragePoolDto) {
    setBusyKey(pool.id);
    setFeedback(null);
    const nextStatus = pool.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
    try {
      const res = await managementClient.updatePool(orgId, pool.id, { status: nextStatus });
      setPools((prev) => prev.map((p) => (p.id === pool.id ? res.pool : p)));
      setFeedback({ type: "success", text: `Pool "${pool.name}" is now ${nextStatus}.` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating pool status",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRefreshPool(poolId: string) {
    setBusyKey(`refresh-${poolId}`);
    setFeedback(null);
    try {
      const res = await managementClient.refreshPool(orgId, poolId, "sync");
      if (res.pool) {
        const refreshed = res.pool;
        setPools((prev) => prev.map((p) => (p.id === poolId ? refreshed : p)));
      }
      setFeedback({ type: "success", text: "Synchronized pool Drive quotas & health checks." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed refreshing pool quotas",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleMemberStatus(poolId: string, connectionId: string, status: MemberStatus) {
    setBusyKey(`member-${poolId}-${connectionId}`);
    setFeedback(null);
    try {
      const res = await managementClient.updatePoolMember(orgId, poolId, connectionId, { status });
      setPools((prev) => prev.map((p) => (p.id === poolId ? res.pool : p)));
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating member status",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveMember(poolId: string, connectionId: string) {
    setBusyKey(`remove-${poolId}-${connectionId}`);
    setFeedback(null);
    try {
      const res = await managementClient.removePoolMember(orgId, poolId, connectionId);
      setPools((prev) => prev.map((p) => (p.id === poolId ? res.pool : p)));
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed removing pool member",
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeletePool(poolId: string) {
    setBusyKey(`delete-${poolId}`);
    setFeedback(null);
    try {
      await managementClient.deletePool(orgId, poolId);
      setPools((prev) => prev.filter((p) => p.id !== poolId));
      setFeedback({ type: "success", text: "Pool deleted." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed deleting pool",
      });
    } finally {
      setBusyKey(null);
    }
  }

  const candidateAccountsForAdd = addMemberPool
    ? driveProviders.filter(
        (d) => !addMemberPool.members.some((m) => m.providerConnectionId === d.id),
      )
    : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Google Drive Account Pools</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Aggregate multiple Google Drive accounts into capacity-weighted or round-robin pools for
            segmented streaming uploads.
          </p>
        </div>
        {canCreate ? (
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Create Drive Pool
          </Button>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      {visiblePools.length === 0 ? (
        <EmptyState
          icon={<Layers className="h-5 w-5" aria-hidden="true" />}
          title="No Google Drive pools configured"
          description="Create a pool to group multiple connected Google Drive accounts and spread S3 objects & multipart segments across accounts."
          action={
            canCreate ? (
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                Create First Pool
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-5">
          {visiblePools.map((pool) => (
            <Card key={pool.id}>
              <CardHeader className="border-b border-border pb-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-lg">{pool.name}</CardTitle>
                      <Badge variant={statusBadgeVariant(pool.status)}>{pool.status}</Badge>
                      <Badge variant="outline">{pool.allocationPolicy}</Badge>
                    </div>
                    <CardDescription>{pool.disclaimer}</CardDescription>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {canUpdate ? (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => void handleRefreshPool(pool.id)}
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${busyKey === `refresh-${pool.id}` ? "animate-spin" : ""}`}
                            aria-hidden="true"
                          />
                          Sync Quotas
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => {
                            setAddMemberPool(pool);
                            setSelectedConnId("");
                          }}
                        >
                          <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                          Add Account
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => void handleTogglePoolStatus(pool)}
                        >
                          {pool.status === "ACTIVE" ? (
                            <>
                              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                              Pause
                            </>
                          ) : (
                            <>
                              <Play className="h-3.5 w-3.5" aria-hidden="true" />
                              Resume
                            </>
                          )}
                        </Button>
                      </>
                    ) : null}
                    {canDelete ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-400 hover:bg-red-950/30 hover:text-red-300"
                        disabled={busyKey !== null}
                        onClick={() => void handleDeletePool(pool.id)}
                        aria-label={`Delete pool ${pool.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Aggregated Stats */}
                <div className="mt-4 grid gap-3 sm:grid-cols-4">
                  <div className="rounded-md border border-border bg-[#080e1c] p-3">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                      Estimated Free
                    </p>
                    <p className="mt-0.5 text-lg font-semibold text-blue-300">
                      {formatBytes(pool.totalEstimatedAvailableBytes)}
                    </p>
                  </div>
                  <div className="rounded-md border border-border bg-[#080e1c] p-3">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                      In-Flight Reserved
                    </p>
                    <p className="mt-0.5 text-lg font-semibold">
                      {formatBytes(pool.totalReservedBytes)}
                    </p>
                  </div>
                  <div className="rounded-md border border-border bg-[#080e1c] p-3">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                      Member Accounts
                    </p>
                    <p className="mt-0.5 text-lg font-semibold">{pool.members.length}</p>
                  </div>
                  <div className="rounded-md border border-border bg-[#080e1c] p-3">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                      Quota Freshness Window
                    </p>
                    <p className="mt-0.5 text-lg font-semibold">{pool.quotaStaleAfterSeconds}s</p>
                  </div>
                </div>
              </CardHeader>

              <CardContent className="pt-4">
                {pool.members.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    No Google Drive accounts assigned to this pool yet.
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Drive Account</TableHead>
                        <TableHead>Conn Health</TableHead>
                        <TableHead>Pool Role</TableHead>
                        <TableHead>Capacity &amp; Headroom</TableHead>
                        <TableHead>Priority / Weight</TableHead>
                        <TableHead>Last Allocated</TableHead>
                        {canUpdate ? <TableHead className="text-right">Actions</TableHead> : null}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pool.members.map((member) => {
                        const conn = member.connection;
                        const pct = computeUsagePercentage(
                          conn.quotaUsedBytes,
                          conn.quotaTotalBytes,
                        );
                        return (
                          <TableRow key={member.id}>
                            <TableCell>
                              <div className="font-medium text-foreground">{conn.name}</div>
                              <div className="text-xs text-muted-foreground">
                                {readConfigString(
                                  conn.publicConfig,
                                  "googleAccountEmail",
                                  "OAuth linked",
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              <Badge variant={statusBadgeVariant(conn.status)}>{conn.status}</Badge>
                              {conn.quotaIsStale ? (
                                <Badge variant="warning" className="ml-1">
                                  STALE
                                </Badge>
                              ) : null}
                            </TableCell>
                            <TableCell>
                              {canUpdate ? (
                                <Select
                                  value={member.status}
                                  onValueChange={(val) =>
                                    void handleMemberStatus(
                                      pool.id,
                                      member.providerConnectionId,
                                      val as MemberStatus,
                                    )
                                  }
                                >
                                  <SelectTrigger className="h-7 w-28 text-xs">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="ACTIVE">ACTIVE</SelectItem>
                                    <SelectItem value="DRAINING">DRAINING</SelectItem>
                                    <SelectItem value="DISABLED">DISABLED</SelectItem>
                                  </SelectContent>
                                </Select>
                              ) : (
                                <Badge variant={statusBadgeVariant(member.status)}>
                                  {member.status}
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell className="min-w-44">
                              <div className="space-y-1">
                                <Progress value={pct} aria-label={`${conn.name} quota`} />
                                <div className="flex justify-between text-[11px] text-muted-foreground">
                                  <span>{formatBytes(conn.quotaAvailableBytes)} free</span>
                                  <span>{formatBytes(conn.reservedBytes)} rsv</span>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="font-mono text-xs">
                              P{member.priority} · W{member.weight}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {formatRelativeTime(member.lastAllocatedAt)}
                            </TableCell>
                            {canUpdate ? (
                              <TableCell className="text-right">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-red-400 hover:bg-red-950/30"
                                  onClick={() =>
                                    void handleRemoveMember(pool.id, member.providerConnectionId)
                                  }
                                  aria-label={`Remove ${conn.name} from pool`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                </Button>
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
          ))}
        </div>
      )}

      {/* Create Pool Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create Google Drive Pool</DialogTitle>
            <DialogDescription>
              Pool multiple Google Drive connections for balanced or priority-ordered storage
              writes.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreatePool(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="pool-name">Pool Name</Label>
              <Input
                id="pool-name"
                required
                minLength={2}
                placeholder="Drive Media Pool"
                value={poolName}
                onChange={(e) => setPoolName(e.target.value)}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pool-policy">Allocation Strategy</Label>
                <Select
                  value={allocationPolicy}
                  onValueChange={(v) => setAllocationPolicy(v as PoolAllocationPolicy)}
                >
                  <SelectTrigger id="pool-policy">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="MOST_AVAILABLE">MOST_AVAILABLE</SelectItem>
                    <SelectItem value="ROUND_ROBIN">ROUND_ROBIN</SelectItem>
                    <SelectItem value="PRIORITY">PRIORITY</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pool-scope">Scope</Label>
                <Select value={poolProjectId} onValueChange={setPoolProjectId}>
                  <SelectTrigger id="pool-scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__ORG_WIDE__">Organization-wide</SelectItem>
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        Project: {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busyKey !== null}>
                Create Pool
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Add Member Dialog */}
      <Dialog
        open={addMemberPool !== null}
        onOpenChange={(open) => (!open ? setAddMemberPool(null) : undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Drive Account to {addMemberPool?.name}</DialogTitle>
            <DialogDescription>
              Choose a connected Google Drive account in this organization.
            </DialogDescription>
          </DialogHeader>
          {candidateAccountsForAdd.length === 0 ? (
            <Alert variant="warning">
              <AlertDescription>
                All connected Google Drive accounts are already members of this pool (or none are
                connected yet).
              </AlertDescription>
            </Alert>
          ) : (
            <form onSubmit={(e) => void handleAddMember(e)} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="member-conn">Google Drive Connection</Label>
                <Select value={selectedConnId} onValueChange={setSelectedConnId}>
                  <SelectTrigger id="member-conn">
                    <SelectValue placeholder="Select Drive connection" />
                  </SelectTrigger>
                  <SelectContent>
                    {candidateAccountsForAdd.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name} ({formatBytes(c.quotaAvailableBytes)} free)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="member-priority">Priority (1 = highest)</Label>
                  <Input
                    id="member-priority"
                    type="number"
                    min={1}
                    max={10000}
                    value={memberPriority}
                    onChange={(e) => setMemberPriority(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="member-weight">Weight</Label>
                  <Input
                    id="member-weight"
                    type="number"
                    min={1}
                    max={1000}
                    value={memberWeight}
                    onChange={(e) => setMemberWeight(e.target.value)}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setAddMemberPool(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!selectedConnId || busyKey !== null}>
                  Add Account
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
