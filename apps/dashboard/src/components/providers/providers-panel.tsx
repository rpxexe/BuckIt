"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Activity, CheckCircle2, KeyRound, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ConnectProviderForm } from "@/components/providers/connect-provider-form";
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
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/ui/state-views";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  computeUsagePercentage,
  formatBytes,
  formatRelativeTime,
  providerLabel,
  readConfigString,
  statusBadgeVariant,
} from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type ProjectDto,
  type ProviderCapabilitiesDto,
  type ProviderConnectionDto,
  type ProviderType,
  type RoleKey,
} from "@/lib/types";

export function ProvidersPanel({
  orgId,
  roleKey,
  projects,
  activeProjectId,
  initialProviders,
  capabilities,
  initialFeedback = null,
}: {
  orgId: string;
  roleKey: RoleKey;
  projects: ProjectDto[];
  activeProjectId: string | null;
  initialProviders: ProviderConnectionDto[];
  capabilities: Partial<Record<ProviderType, ProviderCapabilitiesDto>>;
  initialFeedback?: { type: "error" | "success"; text: string } | null | undefined;
}) {
  const router = useRouter();
  const [providers, setProviders] = React.useState<ProviderConnectionDto[]>(initialProviders);
  const [filter, setFilter] = React.useState<string>("ALL");
  const [connectOpen, setConnectOpen] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = React.useState<ProviderConnectionDto | null>(
    null,
  );
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(initialFeedback);

  React.useEffect(() => {
    if (initialFeedback && typeof window !== "undefined" && window.location.search.includes("oauth=")) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [initialFeedback]);

  const canCreate = hasPermission(roleKey, "provider:create");
  const canUpdate = hasPermission(roleKey, "provider:update");
  const canDelete = hasPermission(roleKey, "provider:delete");

  const filtered = providers.filter((p) => {
    if (activeProjectId && p.projectId && p.projectId !== activeProjectId) {
      return false;
    }
    if (filter !== "ALL" && p.providerType !== filter) {
      return false;
    }
    return true;
  });

  async function handleHealthCheck(providerId: string) {
    setBusyId(providerId);
    setFeedback(null);
    try {
      const res = await managementClient.checkProviderHealth(orgId, providerId);
      setProviders((prev) => prev.map((p) => (p.id === providerId ? res.connection : p)));
      setFeedback({
        type: res.healthy ? "success" : "error",
        text: res.healthy
          ? `Health check passed in ${res.latencyMs}ms.`
          : `Health check failed (${res.connection.lastErrorCode ?? "ERROR"}).`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Health check failed",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRefreshToken(providerId: string) {
    setBusyId(providerId);
    setFeedback(null);
    try {
      const res = await managementClient.refreshProviderToken(orgId, providerId);
      setProviders((prev) => prev.map((p) => (p.id === providerId ? res.provider : p)));
      setFeedback({ type: "success", text: "Google Drive OAuth token refreshed." });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed refreshing OAuth token",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleRotateKey(providerId: string) {
    setBusyId(providerId);
    setFeedback(null);
    try {
      const res = await managementClient.rotateProviderKey(orgId, providerId);
      setProviders((prev) => prev.map((p) => (p.id === providerId ? res.provider : p)));
      setFeedback({
        type: "success",
        text: `Rotated envelope encryption key to ${res.provider.encryptionKeyId ?? "active key"}.`,
      });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed rotating encryption key",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDisconnect() {
    if (!confirmDisconnect) return;
    setBusyId(confirmDisconnect.id);
    setFeedback(null);
    try {
      const res = await managementClient.disconnectProvider(orgId, confirmDisconnect.id);
      setProviders((prev) => prev.map((p) => (p.id === confirmDisconnect.id ? res.provider : p)));
      setConfirmDisconnect(null);
      setFeedback({ type: "success", text: `Disconnected ${res.provider.name}.` });
      router.refresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed disconnecting provider",
      });
    } finally {
      setBusyId(null);
    }
  }

  const capabilityEntries = Object.entries(capabilities) as Array<
    [ProviderType, ProviderCapabilitiesDto]
  >;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Storage Providers</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Connect AWS S3, Cloudflare R2, MinIO, S3-compatible stores, and Google Drive accounts
            with live capacity &amp; health telemetry.
          </p>
        </div>
        {canCreate ? (
          <Button onClick={() => setConnectOpen(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Connect Provider
          </Button>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      <Tabs value={filter} onValueChange={setFilter}>
        <TabsList>
          <TabsTrigger value="ALL">All ({providers.length})</TabsTrigger>
          <TabsTrigger value="GOOGLE_DRIVE">Google Drive</TabsTrigger>
          <TabsTrigger value="AWS_S3">AWS S3</TabsTrigger>
          <TabsTrigger value="CLOUDFLARE_R2">Cloudflare R2</TabsTrigger>
          <TabsTrigger value="MINIO">MinIO</TabsTrigger>
          <TabsTrigger value="S3_COMPATIBLE">S3-Compatible</TabsTrigger>
        </TabsList>
      </Tabs>

      {filtered.length === 0 ? (
        <EmptyState
          title="No matching provider connections"
          description="Connect a storage backend to start pooling Drive capacity or routing virtual S3 buckets."
          action={
            canCreate ? (
              <Button size="sm" onClick={() => setConnectOpen(true)}>
                Connect Provider
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {filtered.map((conn) => {
            const isDrive = conn.providerType === "GOOGLE_DRIVE";
            const isBusy = busyId === conn.id;
            const pct = isDrive
              ? computeUsagePercentage(conn.quotaUsedBytes, conn.quotaTotalBytes)
              : 0;
            const isDisconnected = conn.status === "DISCONNECTED";

            return (
              <Card key={conn.id} className="flex flex-col justify-between">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="truncate">{conn.name}</CardTitle>
                        <Badge variant="outline">{providerLabel(conn.providerType)}</Badge>
                      </div>
                      <CardDescription className="mt-1 truncate">
                        {isDrive
                          ? readConfigString(
                              conn.publicConfig,
                              "googleAccountEmail",
                              "Google Drive OAuth",
                            )
                          : `${readConfigString(conn.publicConfig, "endpoint")} · ${readConfigString(conn.publicConfig, "bucket")}`}
                      </CardDescription>
                    </div>
                    <Badge variant={statusBadgeVariant(conn.status)}>{conn.status}</Badge>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  {/* Capacity / Dialect telemetry */}
                  {isDrive ? (
                    <div className="space-y-2 rounded-md border border-border bg-[#080e1c] p-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">Drive Storage Quota</span>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={conn.quotaIsStale ? "warning" : "secondary"}>
                            {conn.quotaConfidence}
                            {conn.quotaIsStale ? " · STALE" : ""}
                          </Badge>
                        </div>
                      </div>
                      <Progress value={pct} aria-label={`${conn.name} storage usage`} />
                      <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                        <span>Available: {formatBytes(conn.quotaAvailableBytes)}</span>
                        <span>Reserved: {formatBytes(conn.reservedBytes)}</span>
                        <span>Total: {formatBytes(conn.quotaTotalBytes)}</span>
                      </div>
                      <p className="text-[11px] text-muted-foreground/80">{conn.quotaDisclaimer}</p>
                    </div>
                  ) : (
                    <div className="space-y-2 rounded-md border border-border bg-[#080e1c] p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">Region &amp; Addressing</span>
                        <span className="font-mono text-foreground">
                          {readConfigString(conn.publicConfig, "region", "auto")} ·{" "}
                          {conn.publicConfig["forcePathStyle"] ? "path-style" : "virtual-hosted"}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">Access Key Preview</span>
                        <code className="text-blue-300">
                          {readConfigString(conn.publicConfig, "accessKeyIdPreview", "****")}
                        </code>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">In-Flight Reserved</span>
                        <span>{formatBytes(conn.reservedBytes)}</span>
                      </div>
                    </div>
                  )}

                  {/* Health & Error Details */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <Activity className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                      Checked {formatRelativeTime(conn.lastHealthCheckAt)} · Key{" "}
                      <code>{conn.encryptionKeyId ?? "n/a"}</code>
                    </span>
                    {conn.consecutiveFailures > 0 ? (
                      <span className="text-amber-300">
                        {conn.consecutiveFailures} consecutive failure(s)
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Nominal
                      </span>
                    )}
                  </div>

                  {conn.lastErrorMessage ? (
                    <Alert variant="destructive" className="py-2">
                      <AlertDescription>
                        <strong>{conn.lastErrorCode ?? "Error"}:</strong> {conn.lastErrorMessage}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {/* Actions */}
                  <div className="flex flex-wrap gap-2 border-t border-border pt-3">
                    {canUpdate && !isDisconnected ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleHealthCheck(conn.id)}
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${isBusy ? "animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        Health Check
                      </Button>
                    ) : null}
                    {canUpdate && isDrive && !isDisconnected ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleRefreshToken(conn.id)}
                      >
                        Refresh OAuth
                      </Button>
                    ) : null}
                    {canUpdate && !isDisconnected ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleRotateKey(conn.id)}
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        Rotate Key
                      </Button>
                    ) : null}
                    {canDelete && !isDisconnected ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto text-red-400 hover:bg-red-950/30 hover:text-red-300"
                        disabled={isBusy}
                        onClick={() => setConfirmDisconnect(conn)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Disconnect
                      </Button>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Provider Capability Contract Matrix */}
      {capabilityEntries.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Provider Capability Matrix</CardTitle>
            <CardDescription>
              Authoritative dialect capabilities declared by{" "}
              <code>/api/v1/providers/capabilities</code>.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Addressing</TableHead>
                  <TableHead>Quota Sync</TableHead>
                  <TableHead>Native Multipart</TableHead>
                  <TableHead>Flexible Checksums</TableHead>
                  <TableHead>Consistency</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {capabilityEntries.map(([type, cap]) => (
                  <TableRow key={type}>
                    <TableCell className="font-medium">{providerLabel(type)}</TableCell>
                    <TableCell className="font-mono text-xs">
                      {cap.preferredAddressingStyle}
                    </TableCell>
                    <TableCell>{cap.supportsQuota ? "Supported" : "N/A"}</TableCell>
                    <TableCell>
                      {cap.supportsNativeMultipart ? "Native" : "Manifest Segments"}
                    </TableCell>
                    <TableCell>
                      {cap.supportsFlexibleChecksums ? "WHEN_SUPPORTED" : "WHEN_REQUIRED"}
                    </TableCell>
                    <TableCell className="capitalize">{cap.consistencyModel}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}

      {/* Connect Provider Dialog */}
      <Dialog open={connectOpen} onOpenChange={setConnectOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Connect Storage Provider</DialogTitle>
            <DialogDescription>
              Credentials are validated and envelope-encrypted via KMS before storage.
            </DialogDescription>
          </DialogHeader>
          <ConnectProviderForm
            orgId={orgId}
            projects={projects}
            defaultProjectId={activeProjectId}
            onConnected={(provider) => {
              setProviders((prev) => [...prev, provider]);
              setConnectOpen(false);
              setFeedback({ type: "success", text: `Connected provider ${provider.name}.` });
              router.refresh();
            }}
          />
        </DialogContent>
      </Dialog>

      {/* Disconnect Confirmation Dialog */}
      <Dialog
        open={confirmDisconnect !== null}
        onOpenChange={(open) => (!open ? setConfirmDisconnect(null) : undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect {confirmDisconnect?.name}?</DialogTitle>
            <DialogDescription>
              Encrypted credentials will be erased immediately and the connection cannot accept new
              allocations. Existing remote objects remain intact on the upstream provider.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDisconnect(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busyId !== null}
              onClick={() => void handleDisconnect()}
            >
              Disconnect Provider
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
