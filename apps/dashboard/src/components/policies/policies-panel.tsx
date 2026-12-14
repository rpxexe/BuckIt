"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Plus, Shield, Star, Trash2 } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { providerLabel, statusBadgeVariant } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type PlacementFailurePolicy,
  type PoolAllocationPolicy,
  type ProviderConnectionDto,
  type RoleKey,
  type StoragePolicyDto,
  type StoragePolicyMode,
  type StoragePoolDto,
} from "@/lib/types";

export function PoliciesPanel({
  orgId,
  roleKey,
  activeProjectId,
  initialPolicies,
  providers,
  pools,
}: {
  orgId: string;
  roleKey: RoleKey;
  activeProjectId: string | null;
  initialPolicies: StoragePolicyDto[];
  providers: ProviderConnectionDto[];
  pools: StoragePoolDto[];
}) {
  const router = useRouter();
  const [policies, setPolicies] = React.useState<StoragePolicyDto[]>(initialPolicies);
  const [createOpen, setCreateOpen] = React.useState(false);

  const [name, setName] = React.useState("");
  const [mode, setMode] = React.useState<StoragePolicyMode>("PREFERRED_POOL");
  const [allocationPolicy, setAllocationPolicy] =
    React.useState<PoolAllocationPolicy>("MOST_AVAILABLE");
  const [failurePolicy, setFailurePolicy] =
    React.useState<PlacementFailurePolicy>("FALLBACK_TO_SECONDARY");
  const [pinnedConnectionId, setPinnedConnectionId] = React.useState("");
  const [preferredPoolId, setPreferredPoolId] = React.useState("");
  const [preferredIds, setPreferredIds] = React.useState<string[]>([]);
  const [secondaryIds, setSecondaryIds] = React.useState<string[]>([]);
  const [isDefault, setIsDefault] = React.useState(false);

  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const canCreate = hasPermission(roleKey, "policy:create");
  const canUpdate = hasPermission(roleKey, "policy:update");
  const canDelete = hasPermission(roleKey, "policy:delete");

  const activeProviders = providers.filter((p) => p.status !== "DISCONNECTED");

  function handleModeChange(next: StoragePolicyMode) {
    setMode(next);
    if (next === "PINNED_PROVIDER") {
      setFailurePolicy("FAIL_FAST");
    }
  }

  function toggleGroupMember(id: string, tier: "preferred" | "secondary") {
    if (tier === "preferred") {
      setPreferredIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      setSecondaryIds((prev) => prev.filter((x) => x !== id));
    } else {
      setSecondaryIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      setPreferredIds((prev) => prev.filter((x) => x !== id));
    }
  }

  async function handleCreatePolicy(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setFeedback(null);
    setBusyId("create");
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        projectId: activeProjectId,
        isDefault,
        mode,
        allocationPolicy,
        failurePolicy: mode === "PINNED_PROVIDER" ? "FAIL_FAST" : failurePolicy,
      };
      if (mode === "PINNED_PROVIDER") {
        payload["pinnedProviderConnectionId"] = pinnedConnectionId;
      } else if (mode === "PREFERRED_POOL") {
        payload["preferredPoolId"] = preferredPoolId;
      } else {
        payload["members"] = [
          ...preferredIds.map((id, idx) => ({
            providerConnectionId: id,
            priority: idx + 1,
            isPreferred: true,
          })),
          ...secondaryIds.map((id, idx) => ({
            providerConnectionId: id,
            priority: idx + 1,
            isPreferred: false,
          })),
        ];
      }

      const res = await managementClient.createPolicy(orgId, payload);
      setPolicies((prev) => [...prev, res.policy]);
      setCreateOpen(false);
      setName("");
      setPreferredIds([]);
      setSecondaryIds([]);
      setFeedback({ type: "success", text: `Created storage policy "${res.policy.name}".` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed creating storage policy",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleFailurePolicy(policy: StoragePolicyDto) {
    if (policy.mode === "PINNED_PROVIDER") return;
    setBusyId(policy.id);
    setFeedback(null);
    const nextFailurePolicy: PlacementFailurePolicy =
      policy.failurePolicy === "FAIL_FAST" ? "FALLBACK_TO_SECONDARY" : "FAIL_FAST";
    try {
      const res = await managementClient.updatePolicy(orgId, policy.id, {
        failurePolicy: nextFailurePolicy,
      });
      setPolicies((prev) => prev.map((p) => (p.id === policy.id ? res.policy : p)));
      setFeedback({
        type: "success",
        text: `Updated "${policy.name}" failure policy to ${nextFailurePolicy}. Prior objects remain untouched on their manifest providers.`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating policy",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleSetDefault(policy: StoragePolicyDto) {
    setBusyId(policy.id);
    setFeedback(null);
    try {
      const res = await managementClient.updatePolicy(orgId, policy.id, { isDefault: true });
      setPolicies((prev) =>
        prev.map((p) =>
          p.id === policy.id
            ? res.policy
            : p.projectId === res.policy.projectId
              ? { ...p, isDefault: false }
              : p,
        ),
      );
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating default policy",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeletePolicy(policyId: string) {
    setBusyId(policyId);
    setFeedback(null);
    try {
      await managementClient.deletePolicy(orgId, policyId);
      setPolicies((prev) => prev.filter((p) => p.id !== policyId));
      setFeedback({ type: "success", text: "Storage policy deleted." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed deleting policy",
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Storage Placement Policies</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Configure bucket pinning, preferred pools, health-aware multi-provider groups, and
            explicit failure behavior without silent migration.
          </p>
        </div>
        {canCreate ? (
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            New Policy
          </Button>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      {policies.length === 0 ? (
        <EmptyState
          icon={<Shield className="h-5 w-5" aria-hidden="true" />}
          title="No storage policies defined"
          description="Define a pinned provider, preferred Google Drive pool, or multi-provider fallback policy to route new bucket uploads."
          action={
            canCreate ? (
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                Create Storage Policy
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {policies.map((policy) => {
            const pinnedConn = policy.pinnedProviderConnectionId
              ? providers.find((p) => p.id === policy.pinnedProviderConnectionId)
              : undefined;
            const linkedPool = policy.preferredPoolId
              ? pools.find((pl) => pl.id === policy.preferredPoolId)
              : undefined;

            return (
              <Card key={policy.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle>{policy.name}</CardTitle>
                        {policy.isDefault ? <Badge variant="default">Default</Badge> : null}
                      </div>
                      <CardDescription className="mt-1">
                        Mode: <span className="font-mono text-foreground">{policy.mode}</span> ·
                        Allocation:{" "}
                        <span className="font-mono text-foreground">{policy.allocationPolicy}</span>
                      </CardDescription>
                    </div>
                    <Badge variant={policy.failurePolicy === "FAIL_FAST" ? "warning" : "secondary"}>
                      {policy.failurePolicy}
                    </Badge>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4 text-xs">
                  {pinnedConn ? (
                    <div className="rounded-md border border-border bg-[#080e1c] p-3">
                      <span className="text-muted-foreground">Pinned Target: </span>
                      <span className="font-medium text-foreground">{pinnedConn.name}</span>{" "}
                      <Badge variant="outline" className="ml-1">
                        {providerLabel(pinnedConn.providerType)}
                      </Badge>
                    </div>
                  ) : null}

                  {linkedPool ? (
                    <div className="rounded-md border border-border bg-[#080e1c] p-3">
                      <span className="text-muted-foreground">Preferred Drive Pool: </span>
                      <span className="font-medium text-foreground">{linkedPool.name}</span> (
                      {linkedPool.members.length} accounts)
                    </div>
                  ) : null}

                  {policy.mode === "PREFERRED_PROVIDER_GROUP" && policy.members.length > 0 ? (
                    <div className="space-y-1.5 rounded-md border border-border bg-[#080e1c] p-3">
                      <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                        Group Members (Preferred vs Fallback)
                      </p>
                      {policy.members.map((m) => (
                        <div key={m.id} className="flex items-center justify-between gap-2">
                          <span className="truncate text-foreground">
                            {m.connection.name} ({providerLabel(m.connection.providerType)})
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Badge variant={m.isPreferred ? "default" : "outline"}>
                              {m.isPreferred ? "Preferred" : "Secondary"}
                            </Badge>
                            <Badge variant={statusBadgeVariant(m.connection.status)}>
                              {m.connection.status}
                            </Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                    {canUpdate && !policy.isDefault ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === policy.id}
                        onClick={() => void handleSetDefault(policy)}
                      >
                        <Star className="h-3.5 w-3.5" aria-hidden="true" />
                        Set Default
                      </Button>
                    ) : null}
                    {canUpdate && policy.mode !== "PINNED_PROVIDER" ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === policy.id}
                        onClick={() => void handleToggleFailurePolicy(policy)}
                      >
                        Switch to{" "}
                        {policy.failurePolicy === "FAIL_FAST"
                          ? "FALLBACK_TO_SECONDARY"
                          : "FAIL_FAST"}
                      </Button>
                    ) : null}
                    {canDelete ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto text-red-400 hover:bg-red-950/30"
                        disabled={busyId === policy.id}
                        onClick={() => void handleDeletePolicy(policy.id)}
                        aria-label={`Delete policy ${policy.name}`}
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

      {/* Create Policy Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Create Storage Policy</DialogTitle>
            <DialogDescription>
              Route new bucket writes across providers. Existing objects remain readable from their
              segment manifests regardless of policy updates.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreatePolicy(e)} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="pol-name">Policy Name</Label>
              <Input
                id="pol-name"
                required
                minLength={2}
                placeholder="Primary R2 with MinIO Fallback"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="pol-mode">Mode</Label>
                <Select
                  value={mode}
                  onValueChange={(v) => handleModeChange(v as StoragePolicyMode)}
                >
                  <SelectTrigger id="pol-mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="PREFERRED_POOL">PREFERRED_POOL</SelectItem>
                    <SelectItem value="PREFERRED_PROVIDER_GROUP">
                      PREFERRED_PROVIDER_GROUP
                    </SelectItem>
                    <SelectItem value="PINNED_PROVIDER">PINNED_PROVIDER</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-alloc">Allocation</Label>
                <Select
                  value={allocationPolicy}
                  onValueChange={(v) => setAllocationPolicy(v as PoolAllocationPolicy)}
                >
                  <SelectTrigger id="pol-alloc">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="MOST_AVAILABLE">MOST_AVAILABLE</SelectItem>
                    <SelectItem value="PRIORITY">PRIORITY</SelectItem>
                    <SelectItem value="ROUND_ROBIN">ROUND_ROBIN</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-fail">Failure Policy</Label>
                <Select
                  value={mode === "PINNED_PROVIDER" ? "FAIL_FAST" : failurePolicy}
                  onValueChange={(v) => setFailurePolicy(v as PlacementFailurePolicy)}
                  disabled={mode === "PINNED_PROVIDER"}
                >
                  <SelectTrigger id="pol-fail">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="FALLBACK_TO_SECONDARY">FALLBACK_TO_SECONDARY</SelectItem>
                    <SelectItem value="FAIL_FAST">FAIL_FAST</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {mode === "PINNED_PROVIDER" ? (
              <div className="space-y-1.5">
                <Label htmlFor="pol-pinned">Pinned Provider Connection</Label>
                <Select value={pinnedConnectionId} onValueChange={setPinnedConnectionId}>
                  <SelectTrigger id="pol-pinned">
                    <SelectValue placeholder="Choose provider connection" />
                  </SelectTrigger>
                  <SelectContent>
                    {activeProviders.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name} ({providerLabel(p.providerType)})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {mode === "PREFERRED_POOL" ? (
              <div className="space-y-1.5">
                <Label htmlFor="pol-pool">Preferred Drive Pool</Label>
                <Select value={preferredPoolId} onValueChange={setPreferredPoolId}>
                  <SelectTrigger id="pol-pool">
                    <SelectValue placeholder="Choose Drive pool" />
                  </SelectTrigger>
                  <SelectContent>
                    {pools.map((pool) => (
                      <SelectItem key={pool.id} value={pool.id}>
                        {pool.name} ({pool.members.length} accounts)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {mode === "PREFERRED_PROVIDER_GROUP" ? (
              <div className="space-y-2">
                <Label>Group Tier Assignment</Label>
                <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border border-border bg-[#080e1c] p-2.5">
                  {activeProviders.map((conn) => {
                    const isPref = preferredIds.includes(conn.id);
                    const isSec = secondaryIds.includes(conn.id);
                    return (
                      <div
                        key={conn.id}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="truncate">
                          {conn.name} ({providerLabel(conn.providerType)})
                        </span>
                        <div className="flex gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant={isPref ? "default" : "outline"}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => toggleGroupMember(conn.id, "preferred")}
                          >
                            Preferred
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={isSec ? "secondary" : "outline"}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => toggleGroupMember(conn.id, "secondary")}
                          >
                            Fallback
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <Switch id="pol-default" checked={isDefault} onCheckedChange={setIsDefault} />
              <Label htmlFor="pol-default" className="cursor-pointer">
                Set as default storage policy
              </Label>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busyId !== null}>
                Create Policy
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
