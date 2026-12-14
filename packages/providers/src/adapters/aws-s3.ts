import {
  BaseS3ProviderAdapter,
  DefaultS3HealthTransport,
  type S3HealthTransport,
} from "./s3-compatible.js";

export class AwsS3ProviderAdapter extends BaseS3ProviderAdapter {
  constructor(transport: S3HealthTransport = new DefaultS3HealthTransport()) {
    super("AWS_S3", transport);
  }
}
