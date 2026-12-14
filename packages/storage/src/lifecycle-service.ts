import type { BuckItPrismaClient } from "@buckit/db";
import type { ObjectDataPlaneService, ObjectSegmentWithConnection } from "./object-data-plane-service.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface StoredLifecycleRule {
  id: string;
  status: "Enabled" | "Disabled";
  filter?: {
    prefix?: string | undefined;
    tags?: ReadonlyArray<{ key: string; value: string }> | undefined;
  };
  expiration?: {
    days?: number | undefined;
    date?: string | undefined;
    expiredObjectDeleteMarker?: boolean | undefined;
  };
  noncurrentVersionExpiration?: {
    noncurrentDays: number;
    newerNoncurrentVersions?: number | undefined;
  };
  abortIncompleteMultipartUpload?: {
    daysAfterInitiation: number;
  };
}

export interface LifecycleEvaluationSummary {
  bucketsEvaluated: number;
  expiredCurrentCount: number;
  expiredDeleteMarkersCount: number;
  expiredNoncurrentCount: number;
  abortedMultipartCount: number;
  cleanupSegments: ObjectSegmentWithConnection[];
}

function matchesFilter(
  filter: StoredLifecycleRule["filter"],
  key: string,
  tagsRaw: unknown,
): boolean {
  if (!filter) return true;
  if (filter.prefix !== undefined && !key.startsWith(filter.prefix)) {
    return false;
  }
  if (filter.tags && filter.tags.length > 0) {
    const tagMap =
      tagsRaw && typeof tagsRaw === "object" && !Array.isArray(tagsRaw)
        ? (tagsRaw as Record<string, unknown>)
        : {};
    for (const reqTag of filter.tags) {
      if (tagMap[reqTag.key] !== reqTag.value) {
        return false;
      }
    }
  }
  return true;
}

function parseRules(raw: unknown): StoredLifecycleRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is StoredLifecycleRule =>
      typeof r === "object" && r !== null && (r as StoredLifecycleRule).status === "Enabled",
  );
}

export class BucketLifecycleService {
  private readonly prisma: BuckItPrismaClient;
  private readonly dataPlane: ObjectDataPlaneService;

  constructor(deps: { prisma: BuckItPrismaClient; dataPlane: ObjectDataPlaneService }) {
    this.prisma = deps.prisma;
    this.dataPlane = deps.dataPlane;
  }

  async evaluateBucketLifecycle(params: {
    organizationId: string;
    bucketId: string;
    now?: Date | undefined;
  }): Promise<LifecycleEvaluationSummary> {
    const now = params.now ?? new Date();
    const bucket = await this.prisma.bucket.findUnique({
      where: {
        id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
      },
    });
    if (!bucket || bucket.status !== "ACTIVE") {
      return {
        bucketsEvaluated: 0,
        expiredCurrentCount: 0,
        expiredDeleteMarkersCount: 0,
        expiredNoncurrentCount: 0,
        abortedMultipartCount: 0,
        cleanupSegments: [],
      };
    }

    const rules = parseRules(bucket.lifecycleRules);
    if (rules.length === 0) {
      return {
        bucketsEvaluated: 1,
        expiredCurrentCount: 0,
        expiredDeleteMarkersCount: 0,
        expiredNoncurrentCount: 0,
        abortedMultipartCount: 0,
        cleanupSegments: [],
      };
    }

    let expiredCurrentCount = 0;
    let expiredDeleteMarkersCount = 0;
    let expiredNoncurrentCount = 0;
    let abortedMultipartCount = 0;
    const cleanupSegments: ObjectSegmentWithConnection[] = [];

    // 1. Current object expiration
    const expirationRules = rules.filter(
      (r) => r.expiration && (r.expiration.days !== undefined || r.expiration.date !== undefined),
    );
    if (expirationRules.length > 0) {
      const activeObjects = await this.prisma.storageObject.findMany({
        where: {
          bucketId: bucket.id,
          organizationId: bucket.organizationId,
          status: "ACTIVE",
        },
        orderBy: { key: "asc" },
      });

      for (const obj of activeObjects) {
        const shouldExpire = expirationRules.some((rule) => {
          if (!matchesFilter(rule.filter, obj.key, obj.tags)) return false;
          const exp = rule.expiration!;
          if (exp.days !== undefined) {
            return now.getTime() - obj.updatedAt.getTime() >= exp.days * MS_PER_DAY;
          }
          if (exp.date !== undefined) {
            return now.getTime() >= Date.parse(exp.date);
          }
          return false;
        });

        if (shouldExpire) {
          const res = await this.dataPlane.deleteObjectWithManifest(
            {
              organizationId: bucket.organizationId,
              bucketId: bucket.id,
              key: obj.key,
              accessKeyId: "system:lifecycle",
            },
            now,
          );
          if (res?.deleted) {
            expiredCurrentCount += 1;
            cleanupSegments.push(...res.segments);
          }
        }
      }
    }

    // 2. Noncurrent version expiration & expired object delete marker cleanup
    const hasVersionDelegate =
      typeof (this.prisma as { objectVersion?: unknown }).objectVersion === "object" &&
      (this.prisma as { objectVersion?: unknown }).objectVersion !== null;
    const versionRules = rules.filter(
      (r) => r.noncurrentVersionExpiration || r.expiration?.expiredObjectDeleteMarker,
    );

    if (hasVersionDelegate && versionRules.length > 0) {
      const allVersions = await this.prisma.objectVersion.findMany({
        where: {
          bucketId: bucket.id,
          organizationId: bucket.organizationId,
        },
        orderBy: [{ key: "asc" }, { versionNumber: "desc" }],
      });

      const byKey = new Map<string, typeof allVersions>();
      for (const ver of allVersions) {
        const list = byKey.get(ver.key);
        if (list) {
          list.push(ver);
        } else {
          byKey.set(ver.key, [ver]);
        }
      }

      for (const [key, versions] of byKey.entries()) {
        // versions is sorted newest -> oldest
        if (versions.length === 1 && versions[0]!.isDeleteMarker && versions[0]!.isLatest) {
          const dm = versions[0]!;
          const cleanMarker = rules.some(
            (r) =>
              r.expiration?.expiredObjectDeleteMarker === true &&
              matchesFilter(r.filter, key, {}),
          );
          if (cleanMarker) {
            const res = await this.dataPlane.deleteObjectWithManifest(
              {
                organizationId: bucket.organizationId,
                bucketId: bucket.id,
                key,
                versionId: dm.s3VersionId,
                accessKeyId: "system:lifecycle",
              },
              now,
            );
            if (res?.deleted) {
              expiredDeleteMarkersCount += 1;
            }
          }
          continue;
        }

        const noncurrent = versions.filter((v) => !v.isLatest);
        for (let idx = 0; idx < noncurrent.length; idx += 1) {
          const ver = noncurrent[idx]!;
          const fullIdx = versions.indexOf(ver);
          const newerVersion = fullIdx > 0 ? versions[fullIdx - 1]! : undefined;
          const becameNoncurrentAt = newerVersion ? newerVersion.createdAt : ver.createdAt;
          const noncurrentPosition = idx + 1; // 1 = newest noncurrent version

          const shouldExpireNoncurrent = rules.some((rule) => {
            const nve = rule.noncurrentVersionExpiration;
            if (!nve) return false;
            if (!matchesFilter(rule.filter, key, ver.tags)) return false;
            if (
              nve.newerNoncurrentVersions !== undefined &&
              noncurrentPosition <= nve.newerNoncurrentVersions
            ) {
              return false;
            }
            return now.getTime() - becameNoncurrentAt.getTime() >= nve.noncurrentDays * MS_PER_DAY;
          });

          if (shouldExpireNoncurrent) {
            const res = await this.dataPlane.deleteObjectWithManifest(
              {
                organizationId: bucket.organizationId,
                bucketId: bucket.id,
                key,
                versionId: ver.s3VersionId,
                accessKeyId: "system:lifecycle",
              },
              now,
            );
            if (res?.deleted) {
              expiredNoncurrentCount += 1;
              cleanupSegments.push(...res.segments);
            }
          }
        }
      }
    }

    // 3. Abort incomplete multipart uploads
    const abortRules = rules.filter((r) => r.abortIncompleteMultipartUpload);
    if (abortRules.length > 0) {
      const uploads = await this.prisma.uploadOperation.findMany({
        where: {
          bucketId: bucket.id,
          organizationId: bucket.organizationId,
          uploadMode: "MULTIPART",
          status: "UPLOADING",
        },
        orderBy: { createdAt: "asc" },
      });

      for (const up of uploads) {
        const shouldAbort = abortRules.some((rule) => {
          if (!matchesFilter(rule.filter, up.key, {})) return false;
          const days = rule.abortIncompleteMultipartUpload!.daysAfterInitiation;
          return now.getTime() - up.createdAt.getTime() >= days * MS_PER_DAY;
        });

        if (shouldAbort) {
          const aborted = await this.dataPlane.abortMultipartUpload(
            {
              organizationId: bucket.organizationId,
              bucketId: bucket.id,
              key: up.key,
              uploadOperationId: up.id,
              accessKeyId: "system:lifecycle",
            },
            now,
          );
          abortedMultipartCount += 1;
          cleanupSegments.push(...aborted.cleanupSegments);
        }
      }
    }

    return {
      bucketsEvaluated: 1,
      expiredCurrentCount,
      expiredDeleteMarkersCount,
      expiredNoncurrentCount,
      abortedMultipartCount,
      cleanupSegments,
    };
  }

  async evaluateAllDueBuckets(now = new Date(), limit = 100): Promise<LifecycleEvaluationSummary> {
    const buckets = await this.prisma.bucket.findMany({
      where: {
        status: "ACTIVE",
        NOT: { lifecycleRules: { equals: null as unknown as never } },
      },
      take: limit,
      orderBy: { createdAt: "asc" },
    });

    const totals: LifecycleEvaluationSummary = {
      bucketsEvaluated: 0,
      expiredCurrentCount: 0,
      expiredDeleteMarkersCount: 0,
      expiredNoncurrentCount: 0,
      abortedMultipartCount: 0,
      cleanupSegments: [],
    };

    for (const bucket of buckets) {
      const res = await this.evaluateBucketLifecycle({
        organizationId: bucket.organizationId,
        bucketId: bucket.id,
        now,
      });
      totals.bucketsEvaluated += res.bucketsEvaluated;
      totals.expiredCurrentCount += res.expiredCurrentCount;
      totals.expiredDeleteMarkersCount += res.expiredDeleteMarkersCount;
      totals.expiredNoncurrentCount += res.expiredNoncurrentCount;
      totals.abortedMultipartCount += res.abortedMultipartCount;
      totals.cleanupSegments.push(...res.cleanupSegments);
    }

    return totals;
  }
}
