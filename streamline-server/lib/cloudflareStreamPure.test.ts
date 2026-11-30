import test from "node:test";
import assert from "node:assert/strict";
import {
  ROOM_MEDIA_LIMITS,
  buildTusMetadata,
  checkUploadRequest,
  isAbandonedUpload,
  isMediaId,
  playbackTokenExpiry,
  publicRoomMedia,
  readStreamConfig,
  sanitizeMediaName,
  signedManifestUrl,
  statusFromCloudflare,
} from "./cloudflareStreamPure";
import { createStreamClient, StreamApiError } from "../services/cloudflareStream";

const ACCT = "df4e3cd2d3e39008194313b377227e8d";
const UID = "cab807e0c477d01baa20f66c3d1dfc26";

test("readStreamConfig: needs a real account id and a token", () => {
  assert.equal(readStreamConfig({}), null);
  assert.equal(readStreamConfig({ CLOUDFLARE_ACCOUNT_ID: ACCT }), null);
  assert.equal(readStreamConfig({ CLOUDFLARE_ACCOUNT_ID: "nope", CLOUDFLARE_STREAM_API_TOKEN: "t" }), null);
  assert.deepEqual(readStreamConfig({ CLOUDFLARE_ACCOUNT_ID: ACCT, CLOUDFLARE_STREAM_API_TOKEN: " t " }), { accountId: ACCT, apiToken: "t" });
});

test("checkUploadRequest: name, size and per-room limits", () => {
  assert.equal(checkUploadRequest({ name: "", sizeBytes: 10 }, 0).error, "invalid_name");
  assert.equal(checkUploadRequest({ name: "a.mp4", sizeBytes: 0 }, 0).error, "invalid_size");
  assert.equal(checkUploadRequest({ name: "a.mp4", sizeBytes: 1.5 }, 0).error, "invalid_size");
  const big = checkUploadRequest({ name: "a.mp4", sizeBytes: ROOM_MEDIA_LIMITS.maxBytes + 1 }, 0);
  assert.equal(big.error, "file_too_large");
  assert.equal(big.status, 413);
  const full = checkUploadRequest({ name: "a.mp4", sizeBytes: 10 }, ROOM_MEDIA_LIMITS.perRoom);
  assert.equal(full.error, "room_media_limit_reached");
  assert.equal(full.status, 409);
  assert.deepEqual(checkUploadRequest({ name: "C:\\clips\\intro.mov", sizeBytes: 42 }, 3), { ok: true, name: "intro.mov", sizeBytes: 42 });
});

test("sanitizeMediaName strips paths, control chars and markup", () => {
  // Only the last path segment survives; control chars and angle brackets are dropped.
  assert.equal(sanitizeMediaName("../../etc/<b>x</b>\u0007.mp4"), "b.mp4");
  assert.equal(sanitizeMediaName("<script>intro</script>.mp4"), "script.mp4");
  assert.equal(sanitizeMediaName("  my   video.mp4 "), "my video.mp4");
  assert.equal(sanitizeMediaName("x".repeat(300)).length, ROOM_MEDIA_LIMITS.nameMax);
});

test("buildTusMetadata: private, capped duration, expiry, base64 values per Cloudflare's syntax", () => {
  const meta = buildTusMetadata({ name: "Intro clip.mp4", now: new Date("2026-11-30T10:00:00.000Z"), roomId: "room1", mediaId: "abcdefghij12" });
  const pairs = meta.split(",");
  assert.ok(pairs.includes("requiresignedurls"));
  const get = (k: string) => {
    const p = pairs.find((x) => x.startsWith(`${k} `));
    return p ? Buffer.from(p.slice(k.length + 1), "base64").toString("utf8") : null;
  };
  assert.equal(get("name"), "Intro clip.mp4");
  assert.equal(get("maxDurationSeconds"), String(ROOM_MEDIA_LIMITS.maxDurationSeconds));
  assert.equal(get("expiry"), "2026-11-30T16:00:00Z");
  assert.equal(get("streamlineRoomId"), "room1");
  // "key base64value" pairs (flag keys alone), joined by commas with no extra spaces.
  for (const p of pairs) assert.match(p, /^[A-Za-z]+( [A-Za-z0-9+/]+=*)?$/);
});

test("statusFromCloudflare maps Stream states", () => {
  assert.equal(statusFromCloudflare({ status: { state: "pendingupload" } }).status, "uploading");
  assert.deepEqual(statusFromCloudflare({ status: { state: "inprogress", pctComplete: "42.5" } }), { status: "processing", durationSec: null, error: null, pct: 42.5 });
  assert.deepEqual(statusFromCloudflare({ readyToStream: true, duration: 61.4, status: { state: "ready" } }), { status: "ready", durationSec: 61, error: null, pct: 100 });
  const err = statusFromCloudflare({ status: { state: "error", errorReasonText: "Unsupported codec" } });
  assert.equal(err.status, "error");
  assert.equal(err.error, "Unsupported codec");
});

test("signedManifestUrl swaps the video id for the token; rejects anything else", () => {
  const hls = `https://customer-f33zs165nr7gyfy4.cloudflarestream.com/${UID}/manifest/video.m3u8`;
  assert.equal(signedManifestUrl(hls, UID, "eyJtok.en"), "https://customer-f33zs165nr7gyfy4.cloudflarestream.com/eyJtok.en/manifest/video.m3u8");
  assert.equal(signedManifestUrl("https://evil.example.com/" + UID + "/manifest/video.m3u8", UID, "t"), null);
  assert.equal(signedManifestUrl(hls, "otheruid", "t"), null);
  assert.equal(signedManifestUrl(hls, UID, "a/b"), null);
  assert.equal(signedManifestUrl("not a url", UID, "t"), null);
});

test("playbackTokenExpiry covers the video, within 3..24 h", () => {
  const now = 1_700_000_000_000;
  const s = Math.floor(now / 1000);
  assert.equal(playbackTokenExpiry(now, null), s + 3 * 3600);
  assert.equal(playbackTokenExpiry(now, 3 * 3600), s + 5 * 3600);
  assert.equal(playbackTokenExpiry(now, 40 * 3600), s + 24 * 3600);
});

test("publicRoomMedia never exposes the Cloudflare id or owner", () => {
  const p = publicRoomMedia("abcdefghij12", { cfUid: UID, ownerUid: "u1", playbackHls: "x", name: "a", sizeBytes: 5, status: "ready", createdAt: 9 });
  assert.ok(!JSON.stringify(p).includes(UID));
  assert.ok(!("ownerUid" in p) && !("cfUid" in p) && !("playbackHls" in p));
  assert.equal(publicRoomMedia("x", { status: "weird" }).status, "uploading");
  assert.equal(publicRoomMedia("x", { status: "ready", error: "e" }).error, null);
});

test("abandoned uploads and media ids", () => {
  const now = Date.now();
  assert.equal(isAbandonedUpload({ status: "uploading", createdAt: now - 8 * 3600_000 }, now), true);
  assert.equal(isAbandonedUpload({ status: "uploading", createdAt: now - 3600_000 }, now), false);
  assert.equal(isAbandonedUpload({ status: "processing", createdAt: 1 }, now), false);
  assert.equal(isMediaId("AbCdEf0123456789"), true);
  assert.equal(isMediaId("../x"), false);
});

// ---- API client against a fake fetch ------------------------------------

function fakeFetch(handler: (url: string, init: any) => { status: number; headers?: Record<string, string>; body?: any }) {
  const calls: Array<{ url: string; init: any }> = [];
  const fn = (async (url: string, init: any = {}) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("createTusUpload sends tus headers with auth and reads Location + stream-media-id", async () => {
  const { fn, calls } = fakeFetch(() => ({
    status: 201,
    headers: { Location: "https://upload.cloudflarestream.com/tus/abc?tusv2=true", "stream-media-id": UID },
  }));
  const client = createStreamClient({ accountId: ACCT, apiToken: "secret" }, fn);
  const r = await client.createTusUpload({ sizeBytes: 1234, metadata: "name eA==", creator: "u1" });
  assert.deepEqual(r, { uploadUrl: "https://upload.cloudflarestream.com/tus/abc?tusv2=true", cfUid: UID });
  assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCT}/stream?direct_user=true`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret");
  assert.equal(calls[0].init.headers["Tus-Resumable"], "1.0.0");
  assert.equal(calls[0].init.headers["Upload-Length"], "1234");
  assert.equal(calls[0].init.headers["Upload-Creator"], "u1");
});

test("API errors surface as StreamApiError without leaking the token", async () => {
  const { fn } = fakeFetch(() => ({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }));
  const client = createStreamClient({ accountId: ACCT, apiToken: "secret-token" }, fn);
  await assert.rejects(client.createTusUpload({ sizeBytes: 1, metadata: "", creator: "u" }), (e: any) => {
    assert.ok(e instanceof StreamApiError);
    assert.equal(e.status, 403);
    assert.equal(e.code, 10000);
    assert.ok(!String(e.message).includes("secret-token"));
    return true;
  });
});

test("getVideo/deleteVideo treat 404 as gone; createToken posts exp", async () => {
  const { fn, calls } = fakeFetch((url, init) => {
    if (init.method === "POST") return { status: 200, body: { success: true, result: { token: "tok" } } };
    return { status: 404, body: { success: false, errors: [] } };
  });
  const client = createStreamClient({ accountId: ACCT, apiToken: "s" }, fn);
  assert.equal(await client.getVideo(UID), null);
  await client.deleteVideo(UID); // no throw
  assert.equal(await client.createToken(UID, 123), "tok");
  const tokenCall = calls.find((c) => c.url.endsWith("/token"))!;
  assert.deepEqual(JSON.parse(tokenCall.init.body), { exp: 123 });
});
