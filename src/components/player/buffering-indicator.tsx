import { useEffect, useState } from "react";
import { formatBytesPerSec, formatMbpsFromBps } from "@/lib/player/use-network-speed";

export function BufferingIndicator({
  show,
  networkSpeedBps,
}: {
  show: boolean;
  networkSpeedBps?: number | null;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!show) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), 450);
    return () => window.clearTimeout(timer);
  }, [show]);

  if (!visible) return null;

  return (
    <div className="pointer-events-none absolute inset-0 z-[15] flex flex-col items-center justify-center gap-3 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-300">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-black/40 backdrop-blur-md shadow-[0_8px_24px_-10px_rgba(0,0,0,0.7)]">
        <svg
          className="h-9 w-9 text-white motion-safe:animate-spin motion-reduce:animate-none"
          viewBox="0 0 40 40"
          fill="none"
        >
          <circle
            cx="20"
            cy="20"
            r="16"
            stroke="currentColor"
            strokeOpacity="0.2"
            strokeWidth="3"
          />
          <circle
            cx="20"
            cy="20"
            r="16"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray="100"
            strokeDashoffset="72"
          />
        </svg>
      </div>
      {networkSpeedBps != null && (
        <div className="rounded-full border border-white/12 bg-black/65 px-3 py-1 text-[12px] font-medium tabular-nums text-white/85 backdrop-blur-md">
          ↓ {formatBytesPerSec(networkSpeedBps)} ({formatMbpsFromBps(networkSpeedBps)})
        </div>
      )}
    </div>
  );
}
