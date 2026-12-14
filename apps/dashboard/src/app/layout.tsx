import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "BuckIt — Connected Multi-Provider S3 Control Plane",
  description:
    "Unified S3-compatible control plane for pooled Google Drive accounts, AWS S3, Cloudflare R2, and MinIO.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-background text-foreground antialiased">{children}</body>
    </html>
  );
}
