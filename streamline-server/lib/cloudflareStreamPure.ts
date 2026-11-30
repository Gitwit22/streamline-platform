/**
 * Room stream media on Cloudflare Stream: pure rules (no I/O, unit-tested).
 *
 * A room owner uploads videos for one room from Settings -> HLS. The browser
 * uploads straight to Cloudflare Stream with tus (resumable, any size up to
 * the limit) through a one-time URL our server provisions, so big files never
 * pass through our server. Stream converts each upload into adaptive HLS, so
 * playback on stage starts fast and stays smooth even for 4K / high-bitrate
 * originals (the old Media panel played the original file as-is).
 *
 * Videos are private (requiresignedurls): the room's host / co-host gets a
 * short-lived signed manifest URL when they put one on stage.
 *
 *   roomStreamMedia/{mediaId}  { roomId, ownerUid, cfUid, name, sizeBytes,
 *                                status, durationSec, error, createdAt, updatedAt }
 */

export const ROOM_STREAM_MEDIA_COLLECTION = "roomStreamMedia";

export const ROOM_MEDIA_LIMITS = {
  perRoom: 25,
  maxBytes: 20 * 1024 * 1024 * 1024, // 20 GB (Stream accepts up to 30 GB)
  maxDurationSeconds: 4 * 60 * 60, // 4 hours; Stream reserves this until the real length is known
  nameMax: 120,
  /** One-time upload link lifetime (Stream allows 2 min .. 6 h). */
  uploadLinkHours: 6,
} as const;

export type StreamConfig = { accountId: string; apiToken: string };

/** Cloudflare Stream credentials from env, or null when the feature isn't configured. */
export function readStreamConfig(env: Record<string, string | undefined> = process.env): StreamConfig | null {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = String(env.CLOUDFLARE_STREAM_API_TOKEN || "").trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !apiToken) return null;
  return { accountId, apiToken };
}

export type RoomMediaStatus = "uploading" | "processing" | "ready" | "error";

/** Display-safe name: no paths, control characters or angle brackets; capped. */
export function sanitizeMediaName(input: unknown): string {
  let name = String(input ?? "");
  name = name.split(/[\\/]/).pop() || "";
  name = name
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length > ROOM_MEDIA_LIMITS.nameMax) name = name.slice(0, ROOM_MEDIA_LIMITS.nameMax).trimEnd();
  return name;
}

// Flat shape (the server compiles without strictNullChecks, so unions don't narrow).
export type UploadRequestCheck = {
  ok: boolean;
  name?: string;
  sizeBytes?: number;
  error?: string;
  status?: number;
  details?: string;
};

/** Validates POST .../uploads { name, sizeBytes } against limits and the room's current count. */
export function checkUploadRequest(body: unknown, existingCount: number): UploadRequestCheck {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const name = sanitizeMediaName(b.name);
  if (!name) return { ok: false, status: 400, error: "invalid_name" };
  const size = Number(b.sizeBytes);
  if (!Number.isFinite(size) || size <= 0 || Math.floor(size) !== size) {
    return { ok: false, status: 400, error: "invalid_size" };
  }
  if (size > ROOM_MEDIA_LIMITS.maxBytes) {
    return { ok: false, status: 413, error: "file_too_large", details: `Max ${ROOM_MEDIA_LIMITS.maxBytes} bytes` };
  }
  if (existingCount >= ROOM_MEDIA_LIMITS.perRoom) {
    return { ok: false, status: 409, error: "room_media_limit_reached", details: `Max ${ROOM_MEDIA_LIMITS.perRoom} videos per room` };
  }
  return { ok: true, name, sizeBytes: size };
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/**
 * tus Upload-Metadata for the one-time upload: private video, capped
 * duration, link expiry, display name. Keys/values per Cloudflare's docs:
 * "key base64value" pairs joined by commas; flag keys carry no value.
 */
export function buildTusMetadata(opts: { name: string; now: Date; roomId: string; mediaId: string }): string {
  const expiry = new Date(opts.now.getTime() + ROOM_MEDIA_LIMITS.uploadLinkHours * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return [
    `name ${b64(opts.name)}`,
    "requiresignedurls",
    `maxDurationSeconds ${b64(String(ROOM_MEDIA_LIMITS.maxDurationSeconds))}`,
    `expiry ${b64(expiry)}`,
    `streamlineRoomId ${b64(opts.roomId)}`,
    `streamlineMediaId ${b64(opts.mediaId)}`,
  ].join(",");
}

/** Cloudflare video details (subset) -> our status. */
export function statusFromCloudflare(video: any): { status: RoomMediaStatus; durationSec: number | null; error: string | null; pct: number | null } {
  const state = String(video?.status?.state || "").toLowerCase();
  const duration = Number(video?.duration);
  const durationSec = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null;
  const pctRaw = Number(video?.status?.pctComplete);
  const pct = Number.isFinite(pctRaw) ? Math.max(0, Math.min(100, pctRaw)) : null;
  if (state === "error") {
    const reason = String(video?.status?.errorReasonText || video?.status?.errorReasonCode || "").trim();
    return { status: "error", durationSec, error: reason || "Cloudflare couldn't process this video.", pct: null };
  }
  if (video?.readyToStream === true || state === "ready") return { status: "ready", durationSec, error: null, pct: 100 };
  if (state === "pendingupload" || !state) return { status: "uploading", durationSec, error: null, pct: null };
  return { status: "processing", durationSec, error: null, pct };
}

/**
 * Signed HLS manifest URL: Stream's playback.hls with the video id replaced by
 * the signed token (https://customer-<code>.cloudflarestream.com/<token>/manifest/video.m3u8).
 * Null when the details don't carry a usable Stream HLS URL.
 */
export function signedManifestUrl(playbackHls: unknown, cfUid: string, token: string): string | null {
  const hls = typeof playbackHls === "string" ? playbackHls : "";
  let u: URL;
  try {
    u = new URL(hls);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !/^customer-[a-z0-9]+\.cloudflarestream\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split("/");
  if (parts[1] !== cfUid || !token || /[/?#\s]/.test(token)) return null;
  parts[1] = token;
  return `${u.origin}${parts.join("/")}`;
}

/** Token lifetime: the whole video plus slack, at least 3 h, at most 24 h. */
export function playbackTokenExpiry(nowMs: number, durationSec: number | null): number {
  const lifetime = Math.min(24 * 3600, Math.max(3 * 3600, (durationSec || 0) + 2 * 3600));
  return Math.floor(nowMs / 1000) + lifetime;
}

/** Firestore-safe id for our records (Firestore auto ids). */
export function isMediaId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9]{10,40}$/.test(id);
}

export type PublicRoomMedia = {
  id: string;
  name: string;
  sizeBytes: number;
  status: RoomMediaStatus;
  durationSec: number | null;
  processingPct: number | null;
  error: string | null;
  createdAt: number;
};

/** Client-facing shape: never exposes the Cloudflare id or the owner. */
export function publicRoomMedia(id: string, d: any): PublicRoomMedia {
  const status: RoomMediaStatus = ["uploading", "processing", "ready", "error"].includes(d?.status) ? d.status : "uploading";
  const created = d?.createdAt;
  const createdAt =
    typeof created === "number" ? created : typeof created?.toMillis === "function" ? created.toMillis() : 0;
  return {
    id,
    name: typeof d?.name === "string" ? d.name : "Untitled",
    sizeBytes: Number.isFinite(Number(d?.sizeBytes)) ? Number(d.sizeBytes) : 0,
    status,
    durationSec: Number.isFinite(Number(d?.durationSec)) && Number(d.durationSec) > 0 ? Number(d.durationSec) : null,
    processingPct: Number.isFinite(Number(d?.processingPct)) ? Number(d.processingPct) : null,
    error: status === "error" && typeof d?.error === "string" ? d.error : null,
    createdAt,
  };
}

/** Uploads not finished within the link lifetime (+1 h slack) are abandoned. */
export function isAbandonedUpload(d: any, nowMs: number): boolean {
  if (d?.status !== "uploading") return false;
  const created = typeof d?.createdAt === "number" ? d.createdAt : typeof d?.createdAt?.toMillis === "function" ? d.createdAt.toMillis() : 0;
  return created > 0 && nowMs - created > (ROOM_MEDIA_LIMITS.uploadLinkHours + 1) * 3600_000;
}
