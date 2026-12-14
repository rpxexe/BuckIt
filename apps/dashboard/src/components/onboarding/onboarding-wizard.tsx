"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, CheckCircle2, Copy, KeyRound, Loader2 } from "lucide-react";
import { BuckItMark } from "@/components/brand/buckit-mark";
import { ConnectProviderForm } from "@/components/providers/connect-provider-form";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ManagementApiError, managementClient } from "@/lib/management-client";
import type {
  BucketDto,
  CreatedS3AccessKeyResponseDto,
  OrganizationSummaryDto,
  ProjectDto,
  ProviderConnectionDto,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const STEPS = [
  { id: 1, title: "Workspace & Project" },
  { id: 2, title: "Connect Provider" },
  { id: 3, title: "Policy & First Bucket" },
  { id: 4, title: "S3 Access Key" },
] as const;

export function OnboardingWizard({
  initialOrganizations,
  initialOrgId,
  initialProjects,
}: {
  initialOrganizations: OrganizationSummaryDto[];
  initialOrgId: string | null;
  initialProjects: ProjectDto[];
}) {
  const router = useRouter();
  const [step, setStep] = React.useState<number>(initialOrganizations.length === 0 ? 1 : 2);
  const [orgId, setOrgId] = React.useState<string | null>(initialOrgId);
  const [orgName, setOrgName] = React.useState("");
  const [projectName, setProjectName] = React.useState("default");
  const [projects, setProjects] = React.useState<ProjectDto[]>(initialProjects);
  const [activeProjectId, setActiveProjectId] = React.useState<string>(
    initialProjects[0]?.id ?? "",
  );
  const [connectedProvider, setConnectedProvider] = React.useState<ProviderConnectionDto | null>(
    null,
  );
  const [bucketName, setBucketName] = React.useState("");
  const [createdBucket, setCreatedBucket] = React.useState<BucketDto | null>(null);
  const [keyName, setKeyName] = React.useState("onboarding-s3-key");
  const [issuedKey, setIssuedKey] = React.useState<CreatedS3AccessKeyResponseDto | null>(null);
  const [copiedSecret, setCopiedSecret] = React.useState(false);

  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleStep1Submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      let targetOrgId = orgId;
      if (!targetOrgId) {
        const createdOrg = await managementClient.createOrganization({ name: orgName.trim() });
        targetOrgId = createdOrg.organization.id;
        await managementClient.switchOrganization(targetOrgId);
        setOrgId(targetOrgId);
      }

      if (projects.length === 0 || projectName.trim().length >= 2) {
        const createdProject = await managementClient.createProject(targetOrgId, {
          name: projectName.trim() || "default",
        });
        setProjects((prev) => [...prev, createdProject.project]);
        setActiveProjectId(createdProject.project.id);
      }
      setStep(2);
      router.refresh();
    } catch (err) {
      setError(err instanceof ManagementApiError ? err.message : "Failed creating workspace");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStep3Submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!orgId) return;
    setError(null);
    setSubmitting(true);
    try {
      let policyId: string | null = null;
      if (connectedProvider) {
        const createdPolicy = await managementClient.createPolicy(orgId, {
          name: `${bucketName.trim()}-pinned-policy`,
          projectId: activeProjectId || null,
          isDefault: true,
          mode: "PINNED_PROVIDER",
          allocationPolicy: "MOST_AVAILABLE",
          failurePolicy: "FAIL_FAST",
          pinnedProviderConnectionId: connectedProvider.id,
        });
        policyId = createdPolicy.policy.id;
      }

      const created = await managementClient.createBucket(orgId, {
        name: bucketName.trim().toLowerCase(),
        projectId: activeProjectId || projects[0]!.id,
        defaultStoragePolicyId: policyId,
      });
      setCreatedBucket(created.bucket);
      setStep(4);
    } catch (err) {
      setError(err instanceof ManagementApiError ? err.message : "Failed creating bucket");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStep4Submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!orgId) return;
    setError(null);
    setSubmitting(true);
    try {
      const issued = await managementClient.createAccessKey(orgId, {
        name: keyName.trim(),
        projectId: activeProjectId || null,
        roleKey: "ADMIN",
      });
      setIssuedKey(issued);
    } catch (err) {
      setError(err instanceof ManagementApiError ? err.message : "Failed generating S3 access key");
    } finally {
      setSubmitting(false);
    }
  }

  async function copySecret() {
    if (!issuedKey) return;
    await navigator.clipboard.writeText(issuedKey.secretAccessKey);
    setCopiedSecret(true);
  }

  return (
    <div className="min-h-screen bg-background px-4 py-10">
      <div className="mx-auto max-w-3xl space-y-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <BuckItMark />
          {initialOrganizations.length > 0 ? (
            <Button asChild variant="outline" size="sm">
              <Link href="/overview">Back to Control Plane</Link>
            </Button>
          ) : null}
        </div>

        {/* Stepper */}
        <ol className="grid gap-2 sm:grid-cols-4" aria-label="Onboarding progress">
          {STEPS.map((item) => {
            const done = step > item.id || (item.id === 4 && issuedKey !== null);
            const active = step === item.id;
            return (
              <li
                key={item.id}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-xs",
                  active
                    ? "border-blue-500/60 bg-blue-500/10 text-blue-200"
                    : done
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                      : "border-border bg-card text-muted-foreground",
                )}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-current text-[11px] font-semibold">
                  {done ? <Check className="h-3 w-3" /> : item.id}
                </span>
                <span className="font-medium">{item.title}</span>
              </li>
            );
          })}
        </ol>

        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {step === 1 ? (
          <Card>
            <CardHeader>
              <CardTitle>Initialize Organization &amp; Project</CardTitle>
              <CardDescription>
                Every BuckIt resource (providers, Drive pools, buckets, and S3 keys) is scoped to an
                isolated organization.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleStep1Submit(e)} className="space-y-4">
                {!orgId ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="onb-org">Organization Name</Label>
                    <Input
                      id="onb-org"
                      required
                      minLength={2}
                      placeholder="Acme Cloud Storage"
                      value={orgName}
                      onChange={(e) => setOrgName(e.target.value)}
                      disabled={submitting}
                    />
                  </div>
                ) : null}
                <div className="space-y-1.5">
                  <Label htmlFor="onb-proj">Initial Project Name</Label>
                  <Input
                    id="onb-proj"
                    required
                    minLength={2}
                    placeholder="core-storage"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className="flex justify-end">
                  <Button type="submit" disabled={submitting}>
                    {submitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Initializing...
                      </>
                    ) : (
                      "Continue to Provider Setup"
                    )}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        ) : null}

        {step === 2 && orgId ? (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle>Connect Your First Storage Provider</CardTitle>
                  <CardDescription>
                    Choose AWS S3, Cloudflare R2, MinIO, S3-compatible, or link a Google Drive
                    account.
                  </CardDescription>
                </div>
                <Button variant="ghost" size="sm" onClick={() => setStep(3)}>
                  Skip for now
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <ConnectProviderForm
                orgId={orgId}
                projects={projects}
                defaultProjectId={activeProjectId}
                onConnected={(provider) => {
                  setConnectedProvider(provider);
                  setStep(3);
                }}
              />
            </CardContent>
          </Card>
        ) : null}

        {step === 3 && orgId ? (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle>Create Storage Policy &amp; First Bucket</CardTitle>
                  <CardDescription>
                    {connectedProvider
                      ? `Pin bucket writes cleanly to ${connectedProvider.name} (${connectedProvider.providerType}).`
                      : "Create a virtual S3 bucket. You can bind a storage policy anytime."}
                  </CardDescription>
                </div>
                <Button variant="ghost" size="sm" onClick={() => setStep(4)}>
                  Skip for now
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleStep3Submit(e)} className="space-y-4">
                {projects.length > 0 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="onb-bucket-proj">Project</Label>
                    <Select value={activeProjectId} onValueChange={setActiveProjectId}>
                      <SelectTrigger id="onb-bucket-proj">
                        <SelectValue placeholder="Select project" />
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
                ) : null}
                <div className="space-y-1.5">
                  <Label htmlFor="onb-bucket">S3 Bucket Name</Label>
                  <Input
                    id="onb-bucket"
                    required
                    minLength={3}
                    maxLength={63}
                    placeholder="app-assets-prod"
                    value={bucketName}
                    onChange={(e) => setBucketName(e.target.value)}
                    disabled={submitting}
                  />
                </div>
                <div className="flex justify-end">
                  <Button type="submit" disabled={submitting || !activeProjectId}>
                    {submitting ? "Creating bucket..." : "Create Bucket & Continue"}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        ) : null}

        {step === 4 && orgId ? (
          <Card>
            <CardHeader>
              <CardTitle>Issue Your First S3 Access Key</CardTitle>
              <CardDescription>
                Use BuckIt credentials with any AWS SDK v3 client or CLI targeting the S3 gateway.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {createdBucket ? (
                <div className="flex items-center gap-2 text-xs text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>
                    Bucket <code>{createdBucket.name}</code> is active.
                  </span>
                </div>
              ) : null}

              {!issuedKey ? (
                <form onSubmit={(e) => void handleStep4Submit(e)} className="space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="onb-key">Access Key Name</Label>
                    <Input
                      id="onb-key"
                      required
                      minLength={2}
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      disabled={submitting}
                    />
                  </div>
                  <div className="flex items-center justify-between">
                    <Button variant="ghost" type="button" onClick={() => router.push("/overview")}>
                      Finish without key
                    </Button>
                    <Button type="submit" disabled={submitting}>
                      <KeyRound className="h-4 w-4" />
                      {submitting ? "Issuing key..." : "Generate Access Key"}
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="space-y-4">
                  <Alert variant="warning">
                    <AlertTitle>Save your Secret Access Key now</AlertTitle>
                    <AlertDescription>
                      BuckIt stores only a hashed verifier and encrypted derivation material. This
                      secret will never be displayed again.
                    </AlertDescription>
                  </Alert>

                  <div className="space-y-2 rounded-lg border border-border bg-[#070b14] p-4 font-mono text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">Access Key ID:</span>
                      <Badge variant="secondary">{issuedKey.accessKey.accessKeyId}</Badge>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">Secret Access Key:</span>
                      <div className="flex items-center gap-2">
                        <code className="text-blue-300">{issuedKey.secretAccessKey}</code>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void copySecret()}
                          aria-label="Copy secret access key"
                        >
                          {copiedSecret ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedSecret ? "Copied" : "Copy"}
                        </Button>
                      </div>
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <Button onClick={() => router.push("/overview")}>Open BuckIt Dashboard</Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
