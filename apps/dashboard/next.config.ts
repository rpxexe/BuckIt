import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pino", "pg", "ioredis"],
};

export default nextConfig;
