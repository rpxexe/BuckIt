import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

const rootEnvPath = path.resolve(import.meta.dirname, "../../.env");
if (existsSync(rootEnvPath) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnvPath);
}

const nextConfig: NextConfig = {
  ...(process.env["NEXT_OUTPUT_STANDALONE"] === "1" ? { output: "standalone" } : {}),
  serverExternalPackages: ["pino", "pg", "ioredis"],
};

export default nextConfig;
