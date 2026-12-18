import { fetch as tauriHttpFetch } from "@tauri-apps/plugin-http";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getPreparedDebridLink } from "@/lib/debrid/playback-preparation";
import { magnetFromHash, type DebridStore } from "@/lib/debrid/types";
import { safeFetch } from "@/lib/safe-fetch";
import type { EpisodeHint } from "./episode-file";
import type { SelectionContext } from "./selection";
import type { ScoredStream } from "./types";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const probeFetch: typeof fetch = isTauri ? (tauriHttpFetch as unknown as typeof fetch) : safeFetch;

const PROBE_RANGE_BYTES = 256 * 1024; // 256 KiB sample: fast and avoids bandwidth contention
const PROBE_TIMEOUT_MS = 7000;
const PROBE_TTL_MS = 5 * 60 * 1000;
const MANIFEST_URL_RX = /\.(m3u8|mpd)(\?|#|$)/i;

export type SpeedVerdict = "smooth" | "ok" | "tight" | "slow";

export type StreamSpeedState =
  | { status: "idle" }
  | { status: "probing"; liveMbps: number | null }
  | {
      status: "ok";
      mbps: number;
      latencyMs: number;
      bytes: number;
      verdict: SpeedVerdict | null;
      requiredMbps: number | null;
      measuredAt: number;
    }
  | {
      status: "error";
      reason: "unreachable" | "http-error" | "timeout" | "unsupported";
      httpStatus?: number;
    };

export function streamProbeKey(s: Pick<ScoredStream, "url" | "infoHash" | "fileIdx" | "addonId" | "title">): string {
  if (s.url) return `url:${s.url}`;
  if (s.infoHash) return `hash:${s.infoHash.trim().toLowerCase()}:${s.fileIdx ?? ""}`;
  return `other:${s.addonId}:${s.title ?? ""}`;
}

export function requiredStreamMbps(sizeBytes: number | null | undefined, runtimeMinutes: number | null | undefined): number | null {
  if (!sizeBytes || sizeBytes <= 0 || !runtimeMinutes || runtimeMinutes <= 0) return null;
  return (sizeBytes * 8) / (runtimeMinutes * 60) / 1_000_000;
}

export function computeSpeedVerdict(mbps: number, requiredMbps: number | null): SpeedVerdict | null {
  if (requiredMbps == null || requiredMbps <= 0) return null;
  if (mbps >= requiredMbps * 1.5) return "smooth";
  if (mbps >= requiredMbps * 1.1) return "ok";
  if (mbps >= requiredMbps * 0.85) return "tight";
  return "slow";
}

export function formatSpeedMbps(mbps: number): string {
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gbps`;
  if (mbps >= 100) return `${mbps.toFixed(0)} Mbps`;
  return `${mbps.toFixed(1)} Mbps`;
}

export function parseMetaRuntimeMinutes(runtime: string | number | null | undefined): number | null {
  if (typeof runtime === "number") return Number.isFinite(runtime) && runtime > 0 ? runtime : null;
  if (typeof runtime !== "string") return null;
  const trimmed = runtime.trim();
  if (!trimmed) return null;
  const hm = trimmed.match(/(\d+)\s*h(?:\s*(\d+)\s*m)?/i);
  if (hm) {
    const h = parseInt(hm[1], 10);
    const m = hm[2] ? parseInt(hm[2], 10) : 0;
    const total = h * 60 + m;
    return total > 0 ? total : null;
  }
  const m = trimmed.match(/(\d+)/);
  if (!m) return null;
  const mins = parseInt(m[1], 10);
  return Number.isFinite(mins) && mins > 0 ? mins : null;
}

export type ProbeUrlOptions = {
  fetchImpl?: typeof fetch;
  rangeBytes?: number;
  timeoutMs?: number;
  requiredMbps?: number | null;
  signal?: AbortSignal;
  onLive?: (liveMbps: number) => void;
};

export async function probeHttpUrlSpeed(
  url: string,
  opts: ProbeUrlOptions = {},
): Promise<Exclude<StreamSpeedState, { status: "idle" | "probing" }>> {
  const fetchFn = opts.fetchImpl ?? probeFetch;
  const rangeBytes = opts.rangeBytes ?? PROBE_RANGE_BYTES;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;

  if (!/^https?:\/\//i.test(url)) {
    return { status: "error", reason: "unsupported" };
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onAbort);
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  let res: Response | null = null;
  const tStart = performance.now();
  try {
    const headers: Record<string, string> = {};
    if (!MANIFEST_URL_RX.test(url)) {
      headers.Range = `bytes=0-${rangeBytes - 1}`;
    }
    res = await fetchFn(url, {
      method: "GET",
      headers,
      redirect: "follow",
      cache: "no-store",
      signal: ctrl.signal,
    });
    if ((res.status === 405 || res.status === 416 || res.status === 501) && headers.Range) {
      try {
        void res.body?.cancel();
      } catch {
        /* noop */
      }
      res = await fetchFn(url, {
        method: "GET",
        redirect: "follow",
        cache: "no-store",
        signal: ctrl.signal,
      });
    }
  } catch {
    globalThis.clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    return { status: "error", reason: timedOut ? "timeout" : "unreachable" };
  }

  const tHeaders = performance.now();
  const latencyMs = Math.max(1, Math.round(tHeaders - tStart));

  if (!res.ok && res.status !== 206 && res.status !== 200) {
    globalThis.clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    try {
      void res.body?.cancel();
    } catch {
      /* noop */
    }
    return { status: "error", reason: "http-error", httpStatus: res.status };
  }

  let bytesRead = 0;
  let tFirstByte = 0;
  let tLastByte = tHeaders;

  try {
    const reader = res.body?.getReader();
    if (reader) {
      while (bytesRead < rangeBytes) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const now = performance.now();
        if (tFirstByte === 0) tFirstByte = now;
        tLastByte = now;
        bytesRead += chunk.value.length;
        const spanSec = Math.max((now - tHeaders) / 1000, 0.05);
        if (bytesRead >= 16_384) {
          opts.onLive?.((bytesRead * 8) / 1_000_000 / spanSec);
        }
      }
      void reader.cancel().catch(() => {});
    } else {
      const buf = await res.arrayBuffer();
      bytesRead = buf.byteLength;
      tLastByte = performance.now();
    }
  } catch {
    if (bytesRead < 16_384) {
      return { status: "error", reason: timedOut ? "timeout" : "unreachable" };
    }
    tLastByte = performance.now();
  } finally {
    globalThis.clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }

  if (bytesRead <= 0) {
    return { status: "error", reason: "unreachable" };
  }

  // Use header-to-last-byte span when meaningful (>= 50 ms and >= 128 KiB),
  // otherwise include total request time so tiny/buffered responses don't inflate Mbps.
  const transferMs = tLastByte - tHeaders;
  const totalMs = tLastByte - tStart;
  const effectiveSec =
    bytesRead >= 131_072 && transferMs >= 50
      ? transferMs / 1000
      : Math.max(totalMs / 1000, 0.05);
  const mbps = (bytesRead * 8) / 1_000_000 / effectiveSec;
  const reqMbps = opts.requiredMbps ?? null;

  return {
    status: "ok",
    mbps,
    latencyMs,
    bytes: bytesRead,
    verdict: computeSpeedVerdict(mbps, reqMbps),
    requiredMbps: reqMbps,
    measuredAt: Date.now(),
  };
}

async function resolveProbeUrl(
  stream: ScoredStream,
  debrids: DebridStore[],
  signal: AbortSignal,
  opts?: {
    episodeHint?: EpisodeHint;
    selection?: SelectionContext;
    allowDebridResolve?: boolean;
  },
): Promise<string | null> {
  if (stream.url && /^https?:\/\//i.test(stream.url)) {
    return stream.url;
  }
  if (!stream.infoHash || debrids.length === 0) return null;

  const cachedDebrids = debrids.filter((d) => stream.cached[d.slug] || stream.inLibrary[d.slug]);
  const candidates = cachedDebrids.length > 0 ? cachedDebrids : debrids;

  for (const debrid of candidates) {
    if (signal.aborted) return null;
    const prepared = await getPreparedDebridLink(
      stream,
      debrid,
      opts?.episodeHint,
      signal,
      opts?.selection,
    );
    if (prepared?.url && /^https?:\/\//i.test(prepared.url)) {
      return prepared.url;
    }
  }

  if (!opts?.allowDebridResolve || cachedDebrids.length === 0) return null;

  const declaredName = stream.behaviorHints?.filename ?? stream.behaviorHints?.fileName;
  for (const debrid of cachedDebrids) {
    if (signal.aborted) return null;
    try {
      const res = await debrid.playableUrl(
        magnetFromHash(stream.infoHash),
        stream.fileIdx,
        signal,
        opts?.episodeHint,
        declaredName,
        opts?.selection,
      );
      if (res.ok && res.data.url && /^https?:\/\//i.test(res.data.url)) {
        return res.data.url;
      }
    } catch {
      /* try next debrid */
    }
  }
  return null;
}

const probeCache = new Map<string, StreamSpeedState>();
const listeners = new Set<() => void>();
let cacheVersion = 0;

function notify() {
  cacheVersion++;
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): number {
  return cacheVersion;
}

export function readStreamSpeed(key: string): StreamSpeedState {
  const entry = probeCache.get(key);
  if (!entry) return { status: "idle" };
  if (entry.status === "ok" && Date.now() - entry.measuredAt > PROBE_TTL_MS) {
    return { status: "idle" };
  }
  return entry;
}

export function isStreamProbeable(stream: ScoredStream, debrids: DebridStore[]): boolean {
  if (stream.url && /^https?:\/\//i.test(stream.url)) return true;
  if (stream.infoHash && debrids.some((d) => stream.cached[d.slug] || stream.inLibrary[d.slug])) {
    return true;
  }
  return false;
}

export function speedVerdictRank(v: SpeedVerdict | null): number {
  switch (v) {
    case "smooth":
      return 4;
    case "ok":
      return 3;
    case "tight":
      return 2;
    case "slow":
      return 1;
    default:
      return 3;
  }
}

function isBetterProbedCandidate(
  a: { stream: ScoredStream; result: Extract<StreamSpeedState, { status: "ok" }> },
  b: { stream: ScoredStream; result: Extract<StreamSpeedState, { status: "ok" }> },
): boolean {
  const dv = speedVerdictRank(a.result.verdict) - speedVerdictRank(b.result.verdict);
  if (dv !== 0) return dv > 0;
  if (a.result.mbps !== b.result.mbps) return a.result.mbps > b.result.mbps;
  return a.result.latencyMs < b.result.latencyMs;
}

export function pickFastestProbedStream<T extends ScoredStream>(
  streams: readonly T[],
): { stream: T; result: Extract<StreamSpeedState, { status: "ok" }> } | null {
  const resRank = (r: ScoredStream["resolution"]) => {
    switch (r) {
      case "4K":
        return 5;
      case "1080p":
        return 4;
      case "720p":
        return 3;
      case "480p":
        return 2;
      case "SD":
        return 1;
      default:
        return 0;
    }
  };
  let best: { stream: T; result: Extract<StreamSpeedState, { status: "ok" }> } | null = null;
  for (const s of streams) {
    const state = readStreamSpeed(streamProbeKey(s));
    if (state.status !== "ok") continue;
    const cand = { stream: s, result: state };
    if (!best) {
      best = cand;
      continue;
    }
    // Prefer higher quality as long as the stream is playable (not "slow"); otherwise prefer playable.
    const aPlayable = state.verdict !== "slow";
    const bPlayable = best.result.verdict !== "slow";
    if (aPlayable !== bPlayable) {
      if (aPlayable) best = cand;
      continue;
    }
    const dr = resRank(s.resolution) - resRank(best.stream.resolution);
    if (dr !== 0) {
      if (dr > 0) best = cand;
      continue;
    }
    if (isBetterProbedCandidate(cand, best)) best = cand;
  }
  return best;
}

/** Returns the probe key of the best playable stream for each resolution tier. */
export function bestProbeKeysByQuality<T extends ScoredStream>(
  streams: readonly T[],
  resolutionOf: (s: T) => string | null,
): Set<string> {
  const bestByRes = new Map<
    string,
    { key: string; stream: T; result: Extract<StreamSpeedState, { status: "ok" }> }
  >();
  for (const s of streams) {
    const res = resolutionOf(s);
    if (!res) continue;
    const state = readStreamSpeed(streamProbeKey(s));
    if (state.status !== "ok") continue;
    const key = streamProbeKey(s);
    const cand = { key, stream: s, result: state };
    const prev = bestByRes.get(res);
    if (!prev || isBetterProbedCandidate(cand, prev)) {
      bestByRes.set(res, cand);
    }
  }
  return new Set([...bestByRes.values()].map((v) => v.key));
}

export function useStreamSpeedProbes(opts: {
  debrids: DebridStore[];
  runtimeMinutes?: number | null;
  episodeHint?: EpisodeHint;
  selection?: SelectionContext;
}) {
  const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const batchAcRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      batchAcRef.current?.abort();
      batchAcRef.current = null;
    };
  }, []);

  const probeOne = useCallback(
    async (
      stream: ScoredStream,
      options?: { allowDebridResolve?: boolean; signal?: AbortSignal },
    ): Promise<StreamSpeedState> => {
      const key = streamProbeKey(stream);
      const existing = readStreamSpeed(key);
      if (existing.status === "probing") return existing;

      probeCache.set(key, { status: "probing", liveMbps: null });
      notify();

      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      options?.signal?.addEventListener("abort", onAbort);

      try {
        const url = await resolveProbeUrl(stream, opts.debrids, ctrl.signal, {
          episodeHint: opts.episodeHint,
          selection: opts.selection,
          allowDebridResolve: options?.allowDebridResolve ?? true,
        });
        if (!url) {
          const unsupported: StreamSpeedState = { status: "error", reason: "unsupported" };
          probeCache.set(key, unsupported);
          notify();
          return unsupported;
        }
        const reqMbps = requiredStreamMbps(stream.size, opts.runtimeMinutes);
        const result = await probeHttpUrlSpeed(url, {
          requiredMbps: reqMbps,
          signal: ctrl.signal,
          onLive: (liveMbps) => {
            const cur = probeCache.get(key);
            if (cur?.status === "probing") {
              probeCache.set(key, { status: "probing", liveMbps });
              notify();
            }
          },
        });
        if (ctrl.signal.aborted && result.status === "error" && result.reason === "unreachable") {
          probeCache.delete(key);
          notify();
          return { status: "idle" };
        }
        probeCache.set(key, result);
        notify();
        return result;
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
      }
    },
    [opts.debrids, opts.episodeHint, opts.runtimeMinutes, opts.selection],
  );

  const probeBatch = useCallback(
    async (streams: readonly ScoredStream[], limit = 10, concurrency = 1) => {
      batchAcRef.current?.abort();
      const ctrl = new AbortController();
      batchAcRef.current = ctrl;

      const targets: ScoredStream[] = [];
      const seen = new Set<string>();
      let debridResolvesLeft = 8;

      for (const s of streams) {
        if (targets.length >= limit) break;
        const key = streamProbeKey(s);
        if (seen.has(key)) continue;
        const cur = readStreamSpeed(key);
        if (cur.status === "ok" || cur.status === "probing") continue;
        if (s.url && /^https?:\/\//i.test(s.url)) {
          seen.add(key);
          targets.push(s);
        } else if (
          s.infoHash &&
          debridResolvesLeft > 0 &&
          opts.debrids.some((d) => s.cached[d.slug] || s.inLibrary[d.slug])
        ) {
          seen.add(key);
          targets.push(s);
          debridResolvesLeft--;
        }
      }

      if (targets.length === 0) return;
      let done = 0;
      setBatchProgress({ done: 0, total: targets.length });

      let cursor = 0;
      const worker = async () => {
        while (!ctrl.signal.aborted) {
          const idx = cursor++;
          if (idx >= targets.length) break;
          await probeOne(targets[idx], {
            allowDebridResolve: true,
            signal: ctrl.signal,
          });
          if (!ctrl.signal.aborted) {
            done++;
            setBatchProgress({ done, total: targets.length });
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()),
      );

      if (batchAcRef.current === ctrl) {
        batchAcRef.current = null;
        setBatchProgress(null);
      }
    },
    [opts.debrids, probeOne],
  );

  const stopBatch = useCallback(() => {
    batchAcRef.current?.abort();
    batchAcRef.current = null;
    setBatchProgress(null);
  }, []);

  return {
    version,
    batchProgress,
    probeOne,
    probeBatch,
    stopBatch,
    getSpeed: useCallback((s: ScoredStream) => readStreamSpeed(streamProbeKey(s)), []),
  };
}
