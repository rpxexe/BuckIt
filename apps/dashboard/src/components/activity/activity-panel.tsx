"use client";

import * as React from "react";
import { Activity, RefreshCw, Shield } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EmptyState, ErrorState } from "@/components/ui/state-views";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { computeUsagePercentage, formatBytes, formatDateTime, providerLabel } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import type {
  AuditEventDto,
  BucketDto,
  ProviderConnectionDto,
  ProviderType,
  StoragePoolDto,
} from "@/lib/types";

export function ActivityPanel({
  orgId,
  canReadAudit,
  providers,
  pools,
  buckets,
  initialEvents,
}: {
  orgId: string;
  canReadAudit: boolean;
  providers: ProviderConnectionDto[];
  pools: StoragePoolDto[];
  buckets: BucketDto[];
  initialEvents: AuditEventDto[];
}) {
  const [events, setEvents] = React.useState<AuditEventDto[]>(initialEvents);
  const [actionFilter, setActionFilter] = React.useState("");
  const [limit, setLimit] = React.useState("50");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const driveConnections = providers.filter((p) => p.providerType === "GOOGLE_DRIVE");
  const totalDrive = driveConnections.reduce(
    (sum, c) => sum + (c.quotaTotalBytes ? BigInt(c.quotaTotalBytes) : 0n),
    0n,
  );
  const usedDrive = driveConnections.reduce(
    (sum, c) => sum + (c.quotaUsedBytes ? BigInt(c.quotaUsedBytes) : 0n),
    0n,
  );
  const reservedAll = providers.reduce((sum, c) => sum + BigInt(c.reservedBytes || "0"), 0n);

  const countsByType = providers.reduce<Partial<Record<ProviderType, number>>>((acc, p) => {
    acc[p.providerType] = (acc[p.providerType] ?? 0) + 1;
    return acc;
  }, {});

  async function refreshAuditEvents(nextAction = actionFilter, nextLimit = limit) {
    if (!canReadAudit) return;
    setLoading(true);
    setError(null);
    try {
      const res = await managementClient.listAuditEvents(orgId, {
        ...(nextAction.trim() ? { action: nextAction.trim() } : {}),
        limit: Number(nextLimit) || 50,
      });
      setEvents(res.events);
    } catch (err) {
      setError(err instanceof ManagementApiError ? err.message : "Failed loading audit events");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Usage &amp; Activity Telemetry</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Organization storage distribution, active reservations, and immutable security audit
          trail.
        </p>
      </div>

      {/* Usage Breakdown */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Google Drive Quota Footprint</CardDescription>
            <CardTitle className="text-xl">{formatBytes(usedDrive)} used</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <Progress
              value={computeUsagePercentage(usedDrive.toString(), totalDrive.toString())}
              aria-label="Drive usage footprint"
            />
            <p className="text-xs text-muted-foreground">
              Total Capacity: {formatBytes(totalDrive)} across {driveConnections.length} Drive
              accounts
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Provider Fleet Composition</CardDescription>
            <CardTitle className="text-xl">{providers.length} Connections</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-1.5">
            {(Object.entries(countsByType) as Array<[ProviderType, number]>).map(
              ([type, count]) => (
                <Badge key={type} variant="outline">
                  {providerLabel(type)}: {count}
                </Badge>
              ),
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Active Reservations &amp; Scope</CardDescription>
            <CardTitle className="text-xl">{formatBytes(reservedAll)} reserved</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {pools.length} Drive pool(s) · {buckets.length} active S3 bucket(s)
          </CardContent>
        </Card>
      </div>

      {/* Audit Activity Table */}
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-blue-400" aria-hidden="true" />
                Audit Event Stream
              </CardTitle>
              <CardDescription>
                Redacted event history recorded across identity, providers, pools, policies,
                buckets, and access keys.
              </CardDescription>
            </div>
            {canReadAudit ? (
              <div className="flex items-center gap-2">
                <Select
                  value={limit}
                  onValueChange={(v) => {
                    setLimit(v);
                    void refreshAuditEvents(actionFilter, v);
                  }}
                >
                  <SelectTrigger className="h-8 w-28 text-xs" aria-label="Event limit">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="25">Latest 25</SelectItem>
                    <SelectItem value="50">Latest 50</SelectItem>
                    <SelectItem value="100">Latest 100</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={loading}
                  onClick={() => void refreshAuditEvents()}
                  aria-label="Refresh audit events"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                </Button>
              </div>
            ) : null}
          </div>

          {canReadAudit ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void refreshAuditEvents();
              }}
              className="mt-3 flex gap-2"
            >
              <Input
                placeholder="Filter exact action (e.g. provider.created, s3_access_key.created)"
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                aria-label="Filter by action"
              />
              <Button type="submit" variant="secondary" disabled={loading}>
                Filter
              </Button>
            </form>
          ) : null}
        </CardHeader>
        <CardContent className="pt-4">
          {!canReadAudit ? (
            <EmptyState
              icon={<Shield className="h-5 w-5" aria-hidden="true" />}
              title="Audit log restricted"
              description="Your organization role (READONLY) does not include the audit:read permission."
            />
          ) : error ? (
            <ErrorState message={error} onRetry={() => void refreshAuditEvents()} />
          ) : events.length === 0 ? (
            <EmptyState
              title="No matching audit events"
              description="Control-plane mutations will appear here automatically."
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Action</TableHead>
                  <TableHead>Target</TableHead>
                  <TableHead>Metadata</TableHead>
                  <TableHead>Timestamp</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((ev) => (
                  <TableRow key={ev.id}>
                    <TableCell className="font-mono text-xs text-blue-300">{ev.action}</TableCell>
                    <TableCell className="text-xs">
                      <span className="text-foreground">{ev.targetType}</span>
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {ev.targetId.slice(0, 14)}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-md truncate font-mono text-[11px] text-muted-foreground">
                      {JSON.stringify(ev.metadata)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDateTime(ev.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
