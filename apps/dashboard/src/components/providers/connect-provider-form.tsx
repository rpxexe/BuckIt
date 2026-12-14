"use client";

import * as React from "react";
import { ExternalLink, Loader2, ShieldAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import type { ProjectDto, ProviderConnectionDto } from "@/lib/types";

export function ConnectProviderForm({
  orgId,
  projects,
  defaultProjectId,
  onConnected,
}: {
  orgId: string;
  projects: ProjectDto[];
  defaultProjectId?: string | null | undefined;
  onConnected: (provider: ProviderConnectionDto) => void;
}) {
  const [tab, setTab] = React.useState<"aws-s3" | "r2" | "minio" | "s3" | "drive">("aws-s3");
  const [projectId, setProjectId] = React.useState<string>(defaultProjectId ?? "__ORG_WIDE__");
  const [name, setName] = React.useState("");
  const [endpoint, setEndpoint] = React.useState("");
  const [accountId, setAccountId] = React.useState("");
  const [region, setRegion] = React.useState("us-east-1");
  const [bucket, setBucket] = React.useState("");
  const [forcePathStyle, setForcePathStyle] = React.useState(false);
  const [accessKeyId, setAccessKeyId] = React.useState("");
  const [secretAccessKey, setSecretAccessKey] = React.useState("");
  const [verifyOnCreate, setVerifyOnCreate] = React.useState(true);

  // Google Drive OAuth state
  const [oauthUrl, setOauthUrl] = React.useState<string | null>(null);
  const [oauthCode, setOauthCode] = React.useState("");
  const [oauthState, setOauthState] = React.useState("");

  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  function handleTabChange(nextTab: string) {
    setError(null);
    setOauthUrl(null);
    const cast = nextTab as typeof tab;
    setTab(cast);
    if (cast === "aws-s3") {
      setRegion("us-east-1");
      setForcePathStyle(false);
      setEndpoint("");
    } else if (cast === "r2") {
      setRegion("auto");
      setForcePathStyle(true);
      setEndpoint("");
    } else if (cast === "minio" || cast === "s3") {
      setRegion("us-east-1");
      setForcePathStyle(true);
      setEndpoint("");
    }
  }

  const scopedProjectId = projectId === "__ORG_WIDE__" ? null : projectId;

  async function handleS3Submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      let result: { provider: ProviderConnectionDto };
      if (tab === "aws-s3") {
        result = await managementClient.createAwsS3Provider(orgId, {
          name: name.trim(),
          projectId: scopedProjectId,
          region: region.trim() || "us-east-1",
          ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
          bucket: bucket.trim(),
          forcePathStyle,
          accessKeyId: accessKeyId.trim(),
          secretAccessKey,
          verifyOnCreate,
        });
      } else if (tab === "r2") {
        result = await managementClient.createCloudflareR2Provider(orgId, {
          name: name.trim(),
          projectId: scopedProjectId,
          ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
          ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
          region: region.trim() || "auto",
          bucket: bucket.trim(),
          accessKeyId: accessKeyId.trim(),
          secretAccessKey,
          verifyOnCreate,
        });
      } else if (tab === "minio") {
        result = await managementClient.createMinioProvider(orgId, {
          name: name.trim(),
          projectId: scopedProjectId,
          endpoint: endpoint.trim(),
          region: region.trim() || "us-east-1",
          bucket: bucket.trim(),
          forcePathStyle,
          accessKeyId: accessKeyId.trim(),
          secretAccessKey,
          verifyOnCreate,
        });
      } else {
        result = await managementClient.createS3CompatibleProvider(orgId, {
          name: name.trim(),
          projectId: scopedProjectId,
          endpoint: endpoint.trim(),
          region: region.trim() || "us-east-1",
          bucket: bucket.trim(),
          forcePathStyle,
          accessKeyId: accessKeyId.trim(),
          secretAccessKey,
          verifyOnCreate,
        });
      }

      setSecretAccessKey("");
      onConnected(result.provider);
    } catch (err) {
      setError(err instanceof ManagementApiError ? err.message : "Failed to connect provider");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStartDriveOAuth(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    let redirectUrl: string | null = null;
    try {
      const res = await managementClient.startGoogleDriveOAuth(orgId, {
        name: name.trim(),
        projectId: scopedProjectId,
      });
      redirectUrl = res.authorizationUrl;
      window.location.assign(res.authorizationUrl);
    } catch (err) {
      if (redirectUrl) {
        setOauthUrl(redirectUrl);
      }
      setError(err instanceof ManagementApiError ? err.message : "Failed to start Google OAuth");
      setSubmitting(false);
    }
  }

  async function handleCompleteDriveOAuth(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await managementClient.completeGoogleDriveOAuth(orgId, {
        code: oauthCode.trim(),
        state: oauthState.trim(),
      });
      setOauthCode("");
      setOauthState("");
      onConnected(res.provider);
    } catch (err) {
      setError(
        err instanceof ManagementApiError ? err.message : "Failed to complete Google Drive OAuth",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-4">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Tabs value={tab} onValueChange={handleTabChange}>
        <TabsList className="w-full justify-start">
          <TabsTrigger value="aws-s3">AWS S3</TabsTrigger>
          <TabsTrigger value="r2">Cloudflare R2</TabsTrigger>
          <TabsTrigger value="minio">MinIO</TabsTrigger>
          <TabsTrigger value="s3">S3-Compatible</TabsTrigger>
          <TabsTrigger value="drive">Google Drive</TabsTrigger>
        </TabsList>

        {tab !== "drive" ? (
          <TabsContent value={tab}>
            <form onSubmit={(e) => void handleS3Submit(e)} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="prov-name">Connection Name</Label>
                  <Input
                    id="prov-name"
                    required
                    minLength={2}
                    placeholder={
                      tab === "aws-s3"
                        ? "AWS Production S3"
                        : tab === "r2"
                          ? "Cloudflare R2 Primary"
                          : tab === "minio"
                            ? "On-Prem MinIO"
                            : "Custom S3 Target"
                    }
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="prov-project">Scope</Label>
                  <Select value={projectId} onValueChange={setProjectId}>
                    <SelectTrigger id="prov-project">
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

              {tab === "r2" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="r2-account">Cloudflare Account ID</Label>
                    <Input
                      id="r2-account"
                      placeholder="32-char Cloudflare account ID"
                      value={accountId}
                      onChange={(e) => setAccountId(e.target.value)}
                      disabled={submitting}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="prov-endpoint">Endpoint Override (optional)</Label>
                    <Input
                      id="prov-endpoint"
                      type="url"
                      placeholder="https://<account>.r2.cloudflarestorage.com"
                      value={endpoint}
                      onChange={(e) => setEndpoint(e.target.value)}
                      disabled={submitting}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="prov-endpoint">
                    {tab === "aws-s3" ? "Endpoint Override (optional)" : "S3 Endpoint URL"}
                  </Label>
                  <Input
                    id="prov-endpoint"
                    type="url"
                    required={tab !== "aws-s3"}
                    placeholder={
                      tab === "aws-s3"
                        ? "https://s3.us-east-1.amazonaws.com"
                        : tab === "minio"
                          ? "https://minio.internal:9000"
                          : "https://s3.custom.example"
                    }
                    value={endpoint}
                    onChange={(e) => setEndpoint(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="prov-region">Region</Label>
                  <Input
                    id="prov-region"
                    required
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="prov-bucket">Backing Bucket Name</Label>
                  <Input
                    id="prov-bucket"
                    required
                    minLength={3}
                    placeholder="buckit-backing-store"
                    value={bucket}
                    onChange={(e) => setBucket(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="prov-ak">Access Key ID</Label>
                  <Input
                    id="prov-ak"
                    required
                    minLength={3}
                    autoComplete="off"
                    value={accessKeyId}
                    onChange={(e) => setAccessKeyId(e.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="prov-sk">Secret Access Key</Label>
                  <Input
                    id="prov-sk"
                    type="password"
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={secretAccessKey}
                    onChange={(e) => setSecretAccessKey(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border bg-secondary/40 px-3 py-2.5">
                {tab !== "r2" ? (
                  <div className="flex items-center gap-2">
                    <Switch
                      id="prov-path-style"
                      checked={forcePathStyle}
                      onCheckedChange={setForcePathStyle}
                    />
                    <Label htmlFor="prov-path-style" className="cursor-pointer">
                      Force path-style addressing
                    </Label>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    R2 uses path-style addressing &amp; <code>WHEN_REQUIRED</code> checksums.
                  </span>
                )}
                <div className="flex items-center gap-2">
                  <Switch
                    id="prov-verify"
                    checked={verifyOnCreate}
                    onCheckedChange={setVerifyOnCreate}
                  />
                  <Label htmlFor="prov-verify" className="cursor-pointer">
                    Run HeadBucket health check on save
                  </Label>
                </div>
              </div>

              <div className="flex justify-end">
                <Button type="submit" disabled={submitting}>
                  {submitting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      Connecting...
                    </>
                  ) : (
                    "Encrypt & Connect Provider"
                  )}
                </Button>
              </div>
            </form>
          </TabsContent>
        ) : (
          <TabsContent value="drive" className="space-y-4">
            <Alert>
              <ShieldAlert className="h-4 w-4" />
              <AlertTitle>PKCE OAuth 2.0 Authorization</AlertTitle>
              <AlertDescription>
                BuckIt uses PKCE S256 and stores encrypted OAuth refresh tokens on the server.
                Tokens are never returned to the browser.
              </AlertDescription>
            </Alert>

            {!oauthUrl ? (
              <form onSubmit={(e) => void handleStartDriveOAuth(e)} className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="drive-name">Drive Account Label</Label>
                    <Input
                      id="drive-name"
                      required
                      minLength={2}
                      placeholder="Drive Account 01"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      disabled={submitting}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="drive-project">Scope</Label>
                    <Select value={projectId} onValueChange={setProjectId}>
                      <SelectTrigger id="drive-project">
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
                <div className="flex justify-end">
                  <Button type="submit" disabled={submitting}>
                    {submitting ? "Redirecting to Google..." : "Continue with Google"}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="space-y-4 rounded-lg border border-border bg-secondary/40 p-4">
                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground">
                    1. Authorize Google Drive in your browser:
                  </p>
                  <Button asChild size="sm" variant="default">
                    <a href={oauthUrl}>
                      Open Google Consent Screen
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </Button>
                </div>

                <details className="border-t border-border pt-3">
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    Having trouble with automatic redirect? Paste code &amp; state manually
                  </summary>
                  <form
                    onSubmit={(e) => void handleCompleteDriveOAuth(e)}
                    className="mt-3 space-y-3"
                  >
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="oauth-code">Authorization Code</Label>
                        <Input
                          id="oauth-code"
                          required
                          value={oauthCode}
                          onChange={(e) => setOauthCode(e.target.value)}
                          disabled={submitting}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="oauth-state">State Token</Label>
                        <Input
                          id="oauth-state"
                          required
                          value={oauthState}
                          onChange={(e) => setOauthState(e.target.value)}
                          disabled={submitting}
                        />
                      </div>
                    </div>
                    <div className="flex justify-between">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setOauthUrl(null)}
                      >
                        Back
                      </Button>
                      <Button type="submit" size="sm" disabled={submitting}>
                        Complete OAuth Link
                      </Button>
                    </div>
                  </form>
                </details>
              </div>
            )}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
