"use client";

import { ErrorState } from "@/components/ui/state-views";

export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="py-6">
      <ErrorState
        title="Dashboard route error"
        message={error.message || "An unexpected error occurred loading this view."}
        onRetry={reset}
      />
    </div>
  );
}
