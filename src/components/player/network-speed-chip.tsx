import { ArrowDown } from "lucide-react";
import { useT } from "@/lib/i18n";
import { formatBytesPerSec, formatMbpsFromBps } from "@/lib/player/use-network-speed";

export function NetworkSpeedChip({
  bytesPerSec,
  bufferSec,
  visible,
}: {
  bytesPerSec: number | null;
  bufferSec: number | null;
  visible: boolean;
}) {
  const t = useT();
  if (!visible || bytesPerSec == null) return null;

  return (
    <div
      className="pointer-events-none absolute top-32 start-24 z-30 flex items-center gap-2 rounded-full border border-white/12 bg-black/80 py-1.5 ps-2.5 pe-3.5 shadow-[0_12px_32px_-14px_rgba(0,0,0,0.8),inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-2xl animate-in fade-in duration-300"
      role="status"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/8">
        <ArrowDown size={11} strokeWidth={2.5} className="text-emerald-400" />
      </span>
      <div className="flex items-center gap-2 text-[11.5px] font-semibold leading-none tabular-nums text-white/85">
        <span>{formatBytesPerSec(bytesPerSec)}</span>
        <span className="text-white/45 font-normal">({formatMbpsFromBps(bytesPerSec)})</span>
        {bufferSec != null && bufferSec > 0 && (
          <>
            <span className="text-white/25">|</span>
            <span className="text-white/70 font-normal">
              {t("{sec}s buf", { sec: bufferSec.toFixed(1) })}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
