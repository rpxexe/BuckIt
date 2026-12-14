import Link from "next/link";
import { notFound } from "next/navigation";
import { BucketDetailPanel } from "@/components/buckets/bucket-detail-panel";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/state-views";
import { fetchManagementApiServer, requireDashboardContext } from "@/lib/management-server";
import type {
  BucketDto,
  ListObjectsPageResponseDto,
  ProviderConnectionDto,
  StoragePolicyDto,
} from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function BucketDetailPage({
  params,
}: {
  params: Promise<{ bucketId: string }>;
}) {
  const { bucketId } = await params;
  const { activeOrg, projects } = await requireDashboardContext();
  const orgEncoded = encodeURIComponent(activeOrg.id);
  const bucketEncoded = encodeURIComponent(bucketId);

  const [bucketRes, objectsRes, policiesRes, providersRes] = await Promise.all([
    fetchManagementApiServer<{ bucket: BucketDto }>(
      `/api/v1/orgs/${orgEncoded}/buckets/${bucketEncoded}`,
    ),
    fetchManagementApiServer<ListObjectsPageResponseDto>(
      `/api/v1/orgs/${orgEncoded}/buckets/${bucketEncoded}/objects?limit=25`,
    ),
    fetchManagementApiServer<{ policies: StoragePolicyDto[] }>(
      `/api/v1/orgs/${orgEncoded}/storage-policies`,
    ),
    fetchManagementApiServer<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${orgEncoded}/providers`,
    ),
  ]);

  if (bucketRes.status === 404) {
    notFound();
  }
  if (!bucketRes.ok || !bucketRes.data) {
    return (
      <div className="space-y-4">
        <ErrorState message={bucketRes.errorMessage ?? "Unable to load bucket"} />
        <Button asChild variant="outline" size="sm">
          <Link href="/buckets">Back to Buckets</Link>
        </Button>
      </div>
    );
  }

  const bucket = bucketRes.data.bucket;
  const proj = projects.find((p) => p.id === bucket.projectId);

  return (
    <BucketDetailPanel
      orgId={activeOrg.id}
      roleKey={activeOrg.roleKey}
      initialBucket={bucket}
      projectName={proj?.name ?? bucket.projectId}
      policies={policiesRes.data?.policies ?? []}
      providers={providersRes.data?.providers ?? []}
      initialObjects={objectsRes.data?.objects ?? []}
      initialNextCursor={objectsRes.data?.nextCursor ?? null}
      initialIsTruncated={objectsRes.data?.isTruncated ?? false}
    />
  );
}
