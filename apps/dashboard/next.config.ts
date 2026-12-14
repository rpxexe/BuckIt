import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  ...(process.env["NEXT_OUTPUT_STANDALONE"] === "1" ? { output: "standalone" } : {}),
  serverExternalPackages: ["pino", "pg", "ioredis"],
};

export default nextConfig;
