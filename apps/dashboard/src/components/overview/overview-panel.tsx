"use client";

import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  HardDrive,
  KeyRound,
  Layers,
  Shield,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/ui/state-views";
import {
  computeUsagePercentage,
  formatBytes,
  formatRelativeTime,
  providerLabel,
  readConfigString,
  statusBadgeVariant,
} from "@/lib/format";
import type {
  AuditEventDto,
  BucketDto,
  ProviderConnectionDto,
  S3AccessKeyDto,
  StoragePolicyDto,
  StoragePoolDto,
} from "@/lib/types";

export function OverviewPanel({
  orgName,
  providers,
  pools,
  policies,
  buckets,
  accessKeys,
  recentEvents,
}: {
  orgName: string;
  providers: ProviderConnectionDto[];
  pools: StoragePoolDto[];
  policies: StoragePolicyDto[];
  buckets: BucketDto[];
  accessKeys: S3AccessKeyDto[];
  recentEvents: AuditEventDto[];
}) {
  const driveConnections = providers.filter((p) => p.providerType === "GOOGLE_DRIVE");
  const totalDriveBytes = driveConnections.reduce(
    (acc, c) => acc + (c.quotaTotalBytes ? BigInt(c.quotaTotalBytes) : 0n),
    0n,
  );
  const usedDriveBytes = driveConnections.reduce(
    (acc, c) => acc + (c.quotaUsedBytes ? BigInt(c.quotaUsedBytes) : 0n),
    0n,
  );
  const availDriveBytes = driveConnections.reduce(
    (acc, c) => acc + (c.quotaAvailableBytes ? BigInt(c.quotaAvailableBytes) : 0n),
    0n,
  );
  const totalReservedBytes = providers.reduce((acc, c) => acc + BigInt(c.reservedBytes || "0"), 0n);

  const healthyCount = providers.filter((p) => p.status === "CONNECTED").length;
  const degradedCount = providers.filter((p) => p.status === "DEGRADED").length;
  const errorCount = providers.filter((p) => p.status === "ERROR").length;
  const staleDriveCount = driveConnections.filter((p) => p.quotaIsStale).length;

  const activeKeysCount = accessKeys.filter((k) => k.status === "ACTIVE").length;
  const driveUsagePct = computeUsagePercentage(
    usedDriveBytes.toString(),
    totalDriveBytes.toString(),
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {orgName} Overview
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Real-time storage pool capacity, provider health telemetry, and virtual S3 control
            metrics.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href="/providers">Connect Provider</Link>
          </Button>
          <Button asChild size="sm">
            <Link href="/buckets">
              Explore Buckets
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>

      {/* Top KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Pooled Drive Headroom</CardDescription>
              <HardDrive className="h-4 w-4 text-blue-400" aria-hidden="true" />
            </div>
            <CardTitle className="text-2xl font-semibold">{formatBytes(availDriveBytes)}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <Progress value={driveUsagePct} aria-label="Pooled Google Drive utilization" />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Used: {formatBytes(usedDriveBytes)}</span>
              <span>Total: {formatBytes(totalDriveBytes)}</span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Reserved in flight: {formatBytes(totalReservedBytes)}
              {staleDriveCount > 0 ? ` · ${staleDriveCount} stale` : ""}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Provider Health</CardDescription>
              {errorCount > 0 || degradedCount > 0 ? (
                <AlertTriangle className="h-4 w-4 text-amber-400" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
              )}
            </div>
            <CardTitle className="text-2xl font-semibold">
              {healthyCount} / {providers.length} Connected
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-1.5">
            <Badge variant="success">{healthyCount} Healthy</Badge>
            <Badge variant={degradedCount > 0 ? "warning" : "secondary"}>
              {degradedCount} Degraded
            </Badge>
            <Badge variant={errorCount > 0 ? "destructive" : "secondary"}>{errorCount} Error</Badge>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Pools &amp; Policies</CardDescription>
              <Layers className="h-4 w-4 text-blue-400" aria-hidden="true" />
            </div>
            <CardTitle className="text-2xl font-semibold">
              {pools.length} Pools · {policies.length} Policies
            </CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{pools.filter((p) => p.status === "ACTIVE").length} active Drive pools</span>
            <Link href="/policies" className="text-blue-400 hover:underline">
              Configure
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardDescription>Buckets &amp; S3 Keys</CardDescription>
              <Database className="h-4 w-4 text-blue-400" aria-hidden="true" />
            </div>
            <CardTitle className="text-2xl font-semibold">
              {buckets.length} Buckets · {activeKeysCount} Keys
            </CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              {accessKeys.length - activeKeysCount} revoked keys
            </span>
            <Link href="/access-keys" className="text-blue-400 hover:underline">
              Manage keys
            </Link>
          </CardContent>
        </Card>
      </div>

      {/* Main Split: Connections Status + Recent Activity */}
      <div className="grid gap-6 lg:grid-cols-5">
        <Card className="lg:col-span-3">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <div>
              <CardTitle>Connected Storage Backends</CardTitle>
              <CardDescription>
                Health status and headroom observations across all connected targets.
              </CardDescription>
            </div>
            <Button asChild variant="ghost" size="sm">
              <Link href="/providers">View all</Link>
            </Button>
          </CardHeader>
          <CardContent>
            {providers.length === 0 ? (
              <EmptyState
                title="No providers connected yet"
                description="Connect AWS S3, Cloudflare R2, MinIO, or Google Drive accounts to back virtual buckets."
                action={
                  <Button asChild size="sm">
                    <Link href="/providers">Add provider connection</Link>
                  </Button>
                }
              />
            ) : (
              <div className="space-y-3">
                {providers.slice(0, 6).map((conn) => (
                  <div
                    key={conn.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-[#080e1c] px-3.5 py-2.5"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {conn.name}
                        </span>
                        <Badge variant="outline">{providerLabel(conn.providerType)}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {conn.providerType === "GOOGLE_DRIVE"
                          ? `Available ${formatBytes(conn.quotaAvailableBytes)} · Checked ${formatRelativeTime(conn.lastHealthCheckAt)}`
                          : `${readConfigString(conn.publicConfig, "bucket", "bucket")} · Checked ${formatRelativeTime(conn.lastHealthCheckAt)}`}
                      </p>
                    </div>
                    <Badge variant={statusBadgeVariant(conn.status)}>{conn.status}</Badge>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-blue-400" aria-hidden="true" />
                Recent Activity
              </CardTitle>
              <CardDescription>Latest control-plane audit events.</CardDescription>
            </div>
            <Button asChild variant="ghost" size="sm">
              <Link href="/activity">Full log</Link>
            </Button>
          </CardHeader>
          <CardContent>
            {recentEvents.length === 0 ? (
              <div className="flex flex-col items-center py-8 text-center text-xs text-muted-foreground">
                <Shield className="mb-2 h-5 w-5 text-muted-foreground/60" aria-hidden="true" />
                No audit events recorded yet or audit log is restricted to authorized roles.
              </div>
            ) : (
              <ul className="space-y-2.5">
                {recentEvents.slice(0, 7).map((event) => (
                  <li
                    key={event.id}
                    className="flex items-start justify-between gap-2 rounded-md border border-border/70 bg-[#080e1c] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[11px] font-medium text-blue-300">
                        {event.action}
                      </p>
                      <p className="truncate text-muted-foreground">
                        {event.targetType} · {event.targetId.slice(0, 8)}
                      </p>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {formatRelativeTime(event.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
