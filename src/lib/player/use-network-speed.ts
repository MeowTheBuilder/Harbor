import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import type { EngineStats } from "@/lib/torrent/engine-stats";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export type NetworkSpeedSnapshot = {
  /** Download rate in bytes per second. */
  bytesPerSec: number | null;
  /** Demuxer cache / buffer ahead in seconds (when available from mpv). */
  bufferSec: number | null;
};

export function formatBytesPerSec(bps: number): string {
  if (bps >= 1024 ** 2) return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.max(0, Math.round(bps))} B/s`;
}

export function formatMbpsFromBps(bps: number): string {
  const mbps = (bps * 8) / 1_000_000;
  if (mbps >= 100) return `${mbps.toFixed(0)} Mbps`;
  if (mbps >= 1) return `${mbps.toFixed(1)} Mbps`;
  return `${mbps.toFixed(2)} Mbps`;
}

export function useNetworkSpeed(opts: {
  active: boolean;
  isMpv: boolean;
  engineStats?: EngineStats | null;
  intervalMs?: number;
}): NetworkSpeedSnapshot {
  const { active, isMpv, engineStats, intervalMs = 700 } = opts;
  const [mpvSpeed, setMpvSpeed] = useState<number | null>(null);
  const [bufferSec, setBufferSec] = useState<number | null>(null);

  useEffect(() => {
    if (!active || !isMpv || !isTauri) {
      setMpvSpeed(null);
      setBufferSec(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const [speedRes, bufRes] = await Promise.allSettled([
        invoke<unknown>("mpv_get_property_node", { name: "cache-speed" }),
        invoke<unknown>("mpv_get_property_node", { name: "demuxer-cache-duration" }),
      ]);
      if (cancelled) return;
      if (speedRes.status === "fulfilled" && typeof speedRes.value === "number" && Number.isFinite(speedRes.value)) {
        setMpvSpeed(Math.max(0, speedRes.value));
      }
      if (bufRes.status === "fulfilled" && typeof bufRes.value === "number" && Number.isFinite(bufRes.value)) {
        setBufferSec(Math.max(0, bufRes.value));
      }
    };
    void poll();
    const id = window.setInterval(() => void poll(), intervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [active, isMpv, intervalMs]);

  const p2pSpeed = engineStats?.downloadSpeed ?? null;
  const bytesPerSec =
    mpvSpeed != null && (mpvSpeed > 0 || p2pSpeed == null) ? mpvSpeed : p2pSpeed;

  return { bytesPerSec, bufferSec };
}
