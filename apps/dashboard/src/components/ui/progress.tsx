import { cn } from "@/lib/utils";

export function Progress({
  value = 0,
  className,
  barClassName,
  "aria-label": ariaLabel,
}: {
  value?: number | undefined;
  className?: string | undefined;
  barClassName?: string | undefined;
  "aria-label"?: string | undefined;
}) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      className={cn("h-2 w-full overflow-hidden rounded-full bg-muted", className)}
    >
      <div
        className={cn("h-full rounded-full bg-primary transition-all duration-300", barClassName)}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
