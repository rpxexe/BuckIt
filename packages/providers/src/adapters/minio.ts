import {
  BaseS3ProviderAdapter,
  DefaultS3HealthTransport,
  type S3HealthTransport,
} from "./s3-compatible.js";

export class MinioProviderAdapter extends BaseS3ProviderAdapter {
  constructor(transport: S3HealthTransport = new DefaultS3HealthTransport()) {
    super("MINIO", transport);
  }
}
