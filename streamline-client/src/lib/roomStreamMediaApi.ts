/**
 * Room stream media (Cloudflare Stream) client.
 *
 * Server: streamline-server/routes/roomStreamMedia.ts. Videos belong to one
 * room. The owner manages them in Settings -> HLS; in the room the host (or a
 * co-host with layout permission) plays them on stage from the Media panel.
 * Uploads go straight from the browser to Cloudflare (tus, resumable) through
 * a one-time URL the server provisions; Stream converts them to adaptive HLS
 * so they start fast on stage.
 */
import { API_BASE } from "./apiBase";
import { apiFetchAuth } from "./api";

export type RoomMediaStatus = "uploading" | "processing" | "ready" | "error";

export type RoomMediaItem = {
  id: string;
  name: string;
  sizeBytes: number;
  status: RoomMediaStatus;
  durationSec: number | null;
  processingPct: number | null;
  error: string | null;
  createdAt: number;
};

export type RoomMediaList = {
  configured: boolean;
  canUpload: boolean;
  blockedReason: "plan" | "platform" | null;
  items: RoomMediaItem[];
};

/** Mirrors ROOM_MEDIA_LIMITS on the server. */
export const ROOM_MEDIA_LIMITS = { perRoom: 25, maxBytes: 20 * 1024 * 1024 * 1024, maxHours: 4 };

/** tus chunk size: Cloudflare requires a multiple of 256 KiB, >= 5 MB; 50 MB is their recommendation. */
export const TUS_CHUNK_BYTES = 50 * 1024 * 1024;

const ERRORS: Record<string, string> = {
  stream_media_not_configured: "Stream media isn't set up on this server yet.",
  stream_media_not_in_plan: "Stream media is included with HLS plans.",
  feature_disabled: "HLS is temporarily disabled.",
  file_too_large: "That file is too large (20 GB max).",
  room_media_limit_reached: `This room already has ${ROOM_MEDIA_LIMITS.perRoom} videos. Delete one to add another.`,
  invalid_name: "That file name can't be used.",
  invalid_size: "That file is empty.",
  rate_limited: "Too many uploads at once. Wait a few minutes and try again.",
  stream_upload_unavailable: "Couldn't start the upload. Try again.",
  stream_delete_failed: "Couldn't delete it right now. Try again.",
  stream_playback_unavailable: "Couldn't load this video right now. Try again.",
  not_ready: "This video is still processing.",
  media_gone: "This video no longer exists.",
  insufficient_permissions: "You don't have permission to do that in this room.",
  not_found: "This video no longer exists.",
};

async function call<T>(path: string, init: RequestInit = {}, roomAccessToken?: string): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (typeof init.body === "string") headers.set("Content-Type", "application/json");
  if (roomAccessToken) headers.set("x-room-access-token", roomAccessToken);
  let res: Response;
  try {
    res = await apiFetchAuth(`${API_BASE}${path}`, { ...init, headers }, { allowNonOk: true });
  } catch {
    throw new Error("Network error. Check your connection and try again.");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(ERRORS[String(body?.error || "")] || "Something went wrong. Try again.");
  return body as T;
}

const base = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/stream-media`;

export function listRoomMedia(roomId: string): Promise<RoomMediaList> {
  return call<RoomMediaList>(base(roomId), { cache: "no-store" });
}

export function createRoomMediaUpload(roomId: string, file: { name: string; size: number }) {
  return call<{ item: RoomMediaItem; uploadUrl: string }>(`${base(roomId)}/uploads`, {
    method: "POST",
    body: JSON.stringify({ name: file.name, sizeBytes: file.size }),
  });
}

export function deleteRoomMedia(roomId: string, mediaId: string) {
  return call<{ ok: true }>(`${base(roomId)}/${encodeURIComponent(mediaId)}`, { method: "DELETE" });
}

/** In the room: ready videos (host / co-host with layout permission). */
export function listLiveRoomMedia(roomId: string, roomAccessToken: string) {
  return call<{ configured: boolean; items: RoomMediaItem[] }>(`${base(roomId)}/live`, { cache: "no-store" }, roomAccessToken);
}

/** In the room: a short-lived signed HLS URL to play `mediaId` on stage. */
export async function getRoomMediaPlaybackUrl(roomId: string, mediaId: string, roomAccessToken: string): Promise<string> {
  const r = await call<{ url: string }>(`${base(roomId)}/${encodeURIComponent(mediaId)}/playback`, { method: "POST" }, roomAccessToken);
  return r.url;
}

export type UploadHandle = { abort: () => void; done: Promise<void> };

/**
 * Uploads the file to Cloudflare's one-time tus URL (resumable: network
 * blips are retried and continue where they stopped).
 */
export function uploadToStream(file: File, uploadUrl: string, onProgress: (pct: number) => void): UploadHandle {
  let abortFn: () => void = () => {};
  const done = (async () => {
    const { Upload } = await import("tus-js-client");
    await new Promise<void>((resolve, reject) => {
      const upload = new Upload(file, {
        uploadUrl,
        chunkSize: TUS_CHUNK_BYTES,
        retryDelays: [0, 3000, 5000, 10000, 20000],
        // The URL is one-time and already known: don't fingerprint/store it.
        storeFingerprintForResuming: false,
        removeFingerprintOnSuccess: true,
        onProgress: (sent, total) => onProgress(total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0),
        onSuccess: () => resolve(),
        onError: (e) => reject(new Error(e?.message ? `Upload failed: ${e.message}` : "Upload failed.")),
      });
      abortFn = () => {
        void upload.abort(true);
        reject(new Error("Upload cancelled."));
      };
      upload.start();
    });
  })();
  return { abort: () => abortFn(), done };
}

export function formatBytes(n: number): string {
  if (!(n > 0)) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatDuration(sec: number | null): string {
  if (!sec || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
