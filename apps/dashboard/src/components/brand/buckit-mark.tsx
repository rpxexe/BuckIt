import { cn } from "@/lib/utils";

/**
 * Connected-Layers geometric brand mark: restrained architectural stacked planes
 * joined by a single blue control node, avoiding glossy blobs or gradients.
 */
export function BuckItMark({
  className,
  showWordmark = true,
}: {
  className?: string | undefined;
  showWordmark?: boolean | undefined;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2.5 select-none", className)}>
      <svg
        width="28"
        height="28"
        viewBox="0 0 28 28"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0"
      >
        <rect
          x="1"
          y="1"
          width="26"
          height="26"
          rx="6"
          fill="#0c1528"
          stroke="#253a63"
          strokeWidth="1.25"
        />
        {/* Bottom storage plane */}
        <path
          d="M6.5 18.5L14 22L21.5 18.5"
          stroke="#475e8a"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Middle manifest plane */}
        <path
          d="M6.5 14L14 17.5L21.5 14"
          stroke="#60a5fa"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Top unified gateway layer */}
        <path
          d="M14 6L21.5 9.5L14 13L6.5 9.5L14 6Z"
          fill="#2563eb"
          fillOpacity="0.24"
          stroke="#3b82f6"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        {/* Vertical control axis */}
        <path d="M14 13V17.5" stroke="#93c5fd" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      {showWordmark ? (
        <span className="flex flex-col leading-none">
          <span className="text-sm font-semibold tracking-tight text-foreground">BuckIt</span>
          <span className="text-[10px] font-medium uppercase tracking-widest text-blue-400">
            Control Plane
          </span>
        </span>
      ) : null}
    </span>
  );
}
