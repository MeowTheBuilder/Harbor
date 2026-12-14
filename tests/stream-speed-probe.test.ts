import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSpeedVerdict,
  formatSpeedMbps,
  parseMetaRuntimeMinutes,
  probeHttpUrlSpeed,
  requiredStreamMbps,
  streamProbeKey,
} from "../src/lib/streams/speed-probe.ts";

test("parseMetaRuntimeMinutes parses minute and hour formats", () => {
  assert.equal(parseMetaRuntimeMinutes("142 min"), 142);
  assert.equal(parseMetaRuntimeMinutes("2h 15m"), 135);
  assert.equal(parseMetaRuntimeMinutes(95), 95);
  assert.equal(parseMetaRuntimeMinutes(""), null);
  assert.equal(parseMetaRuntimeMinutes(undefined), null);
});

test("requiredStreamMbps and computeSpeedVerdict evaluate playback headroom", () => {
  // 9 GB over 120 minutes = 10 Mbps required
  const sizeBytes = (10 * 1_000_000 * 120 * 60) / 8;
  const req = requiredStreamMbps(sizeBytes, 120);
  assert.ok(req !== null && Math.abs(req - 10) < 0.01);

  assert.equal(computeSpeedVerdict(20, req), "smooth");
  assert.equal(computeSpeedVerdict(12, req), "ok");
  assert.equal(computeSpeedVerdict(9, req), "tight");
  assert.equal(computeSpeedVerdict(5, req), "slow");
  assert.equal(computeSpeedVerdict(50, null), null);
});

test("formatSpeedMbps formats Mbps and Gbps cleanly", () => {
  assert.equal(formatSpeedMbps(12.34), "12.3 Mbps");
  assert.equal(formatSpeedMbps(145.6), "146 Mbps");
  assert.equal(formatSpeedMbps(1250), "1.3 Gbps");
});

test("streamProbeKey produces stable keys for url, hash, and fallback", () => {
  assert.equal(
    streamProbeKey({ url: "https://cdn.example.com/a.mkv", addonId: "a" }),
    "url:https://cdn.example.com/a.mkv",
  );
  assert.equal(
    streamProbeKey({ infoHash: "AABBCC", fileIdx: 2, addonId: "a" }),
    "hash:aabbcc:2",
  );
});

test("probeHttpUrlSpeed measures streamed bytes and handles errors", async () => {
  const chunk = new Uint8Array(128 * 1024);
  const mockFetch: typeof fetch = async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    return new Response(body, { status: 206 });
  };

  let liveCalls = 0;
  const ok = await probeHttpUrlSpeed("https://cdn.example.com/video.mkv", {
    fetchImpl: mockFetch,
    requiredMbps: 10,
    onLive: () => {
      liveCalls++;
    },
  });
  assert.equal(ok.status, "ok");
  if (ok.status === "ok") {
    assert.equal(ok.bytes, 256 * 1024);
    assert.ok(ok.mbps > 0);
    assert.ok(ok.latencyMs >= 1);
    assert.ok(liveCalls >= 1);
  }

  const httpErr = await probeHttpUrlSpeed("https://cdn.example.com/missing.mkv", {
    fetchImpl: async () => new Response(null, { status: 404 }),
  });
  assert.deepEqual(httpErr, { status: "error", reason: "http-error", httpStatus: 404 });

  const unsupported = await probeHttpUrlSpeed("magnet:?xt=urn:btih:1234", {
    fetchImpl: mockFetch,
  });
  assert.deepEqual(unsupported, { status: "error", reason: "unsupported" });
});
