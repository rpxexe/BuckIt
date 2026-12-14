"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Eye,
  FileCode2,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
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
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState } from "@/components/ui/state-views";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatBytes, formatDateTime, providerLabel } from "@/lib/format";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import {
  hasPermission,
  type BucketDto,
  type ProviderConnectionDto,
  type RoleKey,
  type StorageObjectDto,
  type StoragePolicyDto,
} from "@/lib/types";

export function BucketDetailPanel({
  orgId,
  roleKey,
  initialBucket,
  projectName,
  policies,
  providers,
  initialObjects,
  initialNextCursor,
  initialIsTruncated,
}: {
  orgId: string;
  roleKey: RoleKey;
  initialBucket: BucketDto;
  projectName: string;
  policies: StoragePolicyDto[];
  providers: ProviderConnectionDto[];
  initialObjects: StorageObjectDto[];
  initialNextCursor: string | null;
  initialIsTruncated: boolean;
}) {
  const [bucket, setBucket] = React.useState<BucketDto>(initialBucket);
  const [objects, setObjects] = React.useState<StorageObjectDto[]>(initialObjects);
  const [prefixInput, setPrefixInput] = React.useState("");
  const [activePrefix, setActivePrefix] = React.useState("");
  const [pageSize, setPageSize] = React.useState(25);
  const [cursorHistory, setCursorHistory] = React.useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = React.useState(0);
  const [nextCursor, setNextCursor] = React.useState<string | null>(initialNextCursor);
  const [isTruncated, setIsTruncated] = React.useState<boolean>(initialIsTruncated);

  const [loadingPage, setLoadingPage] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [feedback, setFeedback] = React.useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);

  const [inspectedObject, setInspectedObject] = React.useState<StorageObjectDto | null>(null);
  const [inspectLoading, setInspectLoading] = React.useState(false);
  const [confirmDeleteObject, setConfirmDeleteObject] = React.useState<StorageObjectDto | null>(
    null,
  );
  const [deleting, setDeleting] = React.useState(false);

  const canDeleteObject = hasPermission(roleKey, "object:delete");
  const canUpdateBucket = hasPermission(roleKey, "bucket:update");

  const activePolicy = bucket.defaultStoragePolicyId
    ? policies.find((p) => p.id === bucket.defaultStoragePolicyId)
    : undefined;

  const loadObjectsPage = React.useCallback(
    async (params: {
      prefix: string;
      cursor: string | null;
      limit: number;
      nextHistory: Array<string | null>;
      nextIndex: number;
    }) => {
      setLoadingPage(true);
      setLoadError(null);
      try {
        const res = await managementClient.listObjectsPage(orgId, bucket.id, {
          ...(params.prefix ? { prefix: params.prefix } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
          limit: params.limit,
        });
        setObjects(res.objects);
        setNextCursor(res.nextCursor);
        setIsTruncated(res.isTruncated);
        setCursorHistory(params.nextHistory);
        setPageIndex(params.nextIndex);
      } catch (err) {
        setLoadError(
          err instanceof ManagementApiError ? err.message : "Failed listing bucket objects",
        );
      } finally {
        setLoadingPage(false);
      }
    },
    [orgId, bucket.id],
  );

  function handleSearchSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = prefixInput.trim();
    setActivePrefix(trimmed);
    void loadObjectsPage({
      prefix: trimmed,
      cursor: null,
      limit: pageSize,
      nextHistory: [null],
      nextIndex: 0,
    });
  }

  function handlePageSizeChange(value: string) {
    const size = Number(value);
    setPageSize(size);
    void loadObjectsPage({
      prefix: activePrefix,
      cursor: null,
      limit: size,
      nextHistory: [null],
      nextIndex: 0,
    });
  }

  function handleNextPage() {
    if (!nextCursor || loadingPage) return;
    const updatedHistory = [...cursorHistory.slice(0, pageIndex + 1), nextCursor];
    void loadObjectsPage({
      prefix: activePrefix,
      cursor: nextCursor,
      limit: pageSize,
      nextHistory: updatedHistory,
      nextIndex: pageIndex + 1,
    });
  }

  function handlePrevPage() {
    if (pageIndex <= 0 || loadingPage) return;
    const prevIdx = pageIndex - 1;
    const prevCursor = cursorHistory[prevIdx] ?? null;
    void loadObjectsPage({
      prefix: activePrefix,
      cursor: prevCursor,
      limit: pageSize,
      nextHistory: cursorHistory,
      nextIndex: prevIdx,
    });
  }

  async function handleInspectManifest(obj: StorageObjectDto) {
    setInspectLoading(true);
    setInspectedObject(obj);
    try {
      const res = await managementClient.getObject(orgId, bucket.id, obj.key);
      setInspectedObject(res.object);
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed reading object manifest",
      });
    } finally {
      setInspectLoading(false);
    }
  }

  async function handleDeleteObject() {
    if (!confirmDeleteObject) return;
    setDeleting(true);
    setFeedback(null);
    try {
      await managementClient.deleteObject(orgId, bucket.id, confirmDeleteObject.key);
      setObjects((prev) => prev.filter((o) => o.id !== confirmDeleteObject.id));
      setConfirmDeleteObject(null);
      setFeedback({ type: "success", text: `Deleted object "${confirmDeleteObject.key}".` });
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed deleting object",
      });
    } finally {
      setDeleting(false);
    }
  }

  async function handleBucketPolicyChange(nextVal: string) {
    try {
      const res = await managementClient.updateBucket(orgId, bucket.id, {
        defaultStoragePolicyId: nextVal === "__ORG_DEFAULT__" ? null : nextVal,
      });
      setBucket(res.bucket);
      setFeedback({ type: "success", text: "Updated bucket default policy." });
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof ManagementApiError ? err.message : "Failed updating bucket policy",
      });
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Link href="/buckets" className="inline-flex items-center gap-1 hover:text-foreground">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Buckets
            </Link>
            <span>/</span>
            <span>{projectName}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-mono text-2xl font-semibold tracking-tight">{bucket.name}</h1>
            <Badge variant="success">{bucket.status}</Badge>
            <Badge variant="outline">
              {activePolicy ? activePolicy.name : "Org Default Policy"}
            </Badge>
          </div>
        </div>

        {canUpdateBucket ? (
          <div className="flex items-center gap-2">
            <Label htmlFor="detail-pol" className="text-xs text-muted-foreground">
              Policy:
            </Label>
            <Select
              value={bucket.defaultStoragePolicyId ?? "__ORG_DEFAULT__"}
              onValueChange={(v) => void handleBucketPolicyChange(v)}
            >
              <SelectTrigger id="detail-pol" className="h-8 w-52 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__ORG_DEFAULT__">Org / Project Default</SelectItem>
                {policies.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} ({p.mode})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "success"}>
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      ) : null}

      {/* Object Browser Card */}
      <Card>
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Object Browser</CardTitle>
              <CardDescription>
                Cursor-paginated logical objects. Objects read from their committed{" "}
                <code>ObjectSegment</code> manifests regardless of policy edits.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Select value={String(pageSize)} onValueChange={handlePageSizeChange}>
                <SelectTrigger className="h-8 w-28 text-xs" aria-label="Objects per page">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10 / page</SelectItem>
                  <SelectItem value="25">25 / page</SelectItem>
                  <SelectItem value="50">50 / page</SelectItem>
                  <SelectItem value="100">100 / page</SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void loadObjectsPage({
                    prefix: activePrefix,
                    cursor: cursorHistory[pageIndex] ?? null,
                    limit: pageSize,
                    nextHistory: cursorHistory,
                    nextIndex: pageIndex,
                  })
                }
                disabled={loadingPage}
                aria-label="Refresh object list"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loadingPage ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
              </Button>
            </div>
          </div>

          <form onSubmit={handleSearchSubmit} className="mt-3 flex gap-2">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                placeholder="Filter by key prefix (e.g. backups/2026/)"
                className="pl-9"
                aria-label="Object prefix filter"
                value={prefixInput}
                onChange={(e) => setPrefixInput(e.target.value)}
              />
            </div>
            <Button type="submit" variant="secondary" disabled={loadingPage}>
              Search Prefix
            </Button>
          </form>
        </CardHeader>

        <CardContent className="pt-4">
          {loadError ? (
            <ErrorState
              message={loadError}
              onRetry={() =>
                void loadObjectsPage({
                  prefix: activePrefix,
                  cursor: cursorHistory[pageIndex] ?? null,
                  limit: pageSize,
                  nextHistory: cursorHistory,
                  nextIndex: pageIndex,
                })
              }
            />
          ) : loadingPage ? (
            <div className="space-y-2 py-2" aria-busy="true">
              {Array.from({ length: 5 }).map((_, idx) => (
                <Skeleton key={idx} className="h-10 w-full" />
              ))}
            </div>
          ) : objects.length === 0 ? (
            <EmptyState
              icon={<FileCode2 className="h-5 w-5" aria-hidden="true" />}
              title={activePrefix ? "No objects match prefix" : "Bucket is empty"}
              description={
                activePrefix
                  ? `No active objects begin with "${activePrefix}".`
                  : "Upload objects via the S3 Gateway (port 3002) using an AWS SDK v3 client or AWS CLI."
              }
            />
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Object Key</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Content Type</TableHead>
                    <TableHead>ETag</TableHead>
                    <TableHead>Version</TableHead>
                    <TableHead>Committed</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {objects.map((obj) => (
                    <TableRow key={obj.id}>
                      <TableCell className="max-w-xs truncate font-mono text-xs text-blue-300">
                        {obj.key}
                      </TableCell>
                      <TableCell className="text-xs">{formatBytes(obj.sizeBytes)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {obj.contentType}
                      </TableCell>
                      <TableCell className="max-w-36 truncate font-mono text-[11px] text-muted-foreground">
                        {obj.etag ?? "—"}
                      </TableCell>
                      <TableCell className="font-mono text-xs">v{obj.currentVersion}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDateTime(obj.committedAt ?? obj.updatedAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void handleInspectManifest(obj)}
                            aria-label={`Inspect manifest for ${obj.key}`}
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            Manifest
                          </Button>
                          {canDeleteObject ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-red-400 hover:bg-red-950/30"
                              onClick={() => setConfirmDeleteObject(obj)}
                              aria-label={`Delete ${obj.key}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              {/* Pagination Controls */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4 text-xs text-muted-foreground">
                <span>
                  Page {pageIndex + 1} · Showing {objects.length} object(s)
                  {activePrefix ? ` for prefix "${activePrefix}"` : ""}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handlePrevPage}
                    disabled={pageIndex === 0 || loadingPage}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    Previous
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleNextPage}
                    disabled={!isTruncated || !nextCursor || loadingPage}
                  >
                    Next
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Object Segment Manifest Inspector */}
      <Dialog
        open={inspectedObject !== null}
        onOpenChange={(open) => (!open ? setInspectedObject(null) : undefined)}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-mono text-base break-all">
              {inspectedObject?.key}
            </DialogTitle>
            <DialogDescription>
              Logical manifest metadata and ordered provider segment map.
            </DialogDescription>
          </DialogHeader>

          {inspectLoading ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading segment manifest...
            </div>
          ) : inspectedObject ? (
            <div className="space-y-4 text-xs">
              <div className="grid gap-2 rounded-md border border-border bg-[#080e1c] p-3 sm:grid-cols-2">
                <div>
                  <span className="text-muted-foreground">Size: </span>
                  <span className="font-medium">{formatBytes(inspectedObject.sizeBytes)}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Version: </span>
                  <span className="font-mono">v{inspectedObject.currentVersion}</span>
                </div>
                <div className="sm:col-span-2 break-all">
                  <span className="text-muted-foreground">SHA-256: </span>
                  <code className="text-blue-300">{inspectedObject.checksumSha256 ?? "—"}</code>
                </div>
                <div className="sm:col-span-2 break-all">
                  <span className="text-muted-foreground">ETag: </span>
                  <code>{inspectedObject.etag ?? "—"}</code>
                </div>
              </div>

              <div className="space-y-2">
                <h4 className="font-semibold text-foreground">
                  Ordered Segments ({inspectedObject.segments?.length ?? 0})
                </h4>
                {!inspectedObject.segments || inspectedObject.segments.length === 0 ? (
                  <p className="text-muted-foreground">Zero-byte object (no remote segments).</p>
                ) : (
                  <div className="max-h-60 space-y-2 overflow-y-auto">
                    {inspectedObject.segments.map((seg) => {
                      const conn = providers.find((p) => p.id === seg.providerConnectionId);
                      return (
                        <div
                          key={seg.id}
                          className="rounded-md border border-border bg-[#080e1c] p-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono font-medium text-blue-300">
                              Segment #{seg.segmentIndex}
                              {seg.partNumber !== null ? ` (Part ${seg.partNumber})` : ""}
                            </span>
                            <Badge variant="outline">
                              {conn
                                ? `${conn.name} (${providerLabel(conn.providerType)})`
                                : seg.providerConnectionId}
                            </Badge>
                          </div>
                          <div className="mt-1 flex flex-wrap gap-3 text-[11px] text-muted-foreground">
                            <span>Offset: {seg.byteOffset}</span>
                            <span>Size: {formatBytes(seg.sizeBytes)}</span>
                            <span className="truncate">
                              Remote: <code>{seg.remoteObjectKey ?? seg.remoteFileId ?? "—"}</code>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Delete Object Confirmation */}
      <Dialog
        open={confirmDeleteObject !== null}
        onOpenChange={(open) => (!open ? setConfirmDeleteObject(null) : undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete object?</DialogTitle>
            <DialogDescription className="break-all font-mono">
              {confirmDeleteObject?.key}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteObject(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDeleteObject()}
            >
              {deleting ? "Deleting..." : "Delete Object"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
