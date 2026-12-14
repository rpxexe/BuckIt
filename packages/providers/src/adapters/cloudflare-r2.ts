import {
  BaseS3ProviderAdapter,
  DefaultS3HealthTransport,
  type S3HealthTransport,
} from "./s3-compatible.js";

export class CloudflareR2ProviderAdapter extends BaseS3ProviderAdapter {
  constructor(transport: S3HealthTransport = new DefaultS3HealthTransport()) {
    super("CLOUDFLARE_R2", transport);
  }
}
