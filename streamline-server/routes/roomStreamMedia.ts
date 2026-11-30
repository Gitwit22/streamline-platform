import { Router } from "express";
import { firestore as db } from "../firebaseAdmin";
import { requireAuth } from "../middleware/requireAuth";
import { requireRoomAccessToken, type RoomAccessClaims } from "../middleware/roomAccessToken";
import { PERMISSION_ERRORS } from "../lib/permissionErrors";
import { actorMay } from "../lib/roomModerationPolicy";
import { getEffectiveEntitlements } from "../lib/effectiveEntitlements";
import { checkFeature } from "../lib/entitlements";
import { LIMIT_ERRORS } from "../lib/limitErrors";
import { SlidingWindowLimiter, rateLimit } from "../lib/rateLimit";
import {
  buildTusMetadata,
  checkUploadRequest,
  isAbandonedUpload,
  isMediaId,
  playbackTokenExpiry,
  publicRoomMedia,
  readStreamConfig,
  signedManifestUrl,
  statusFromCloudflare,
} from "../lib/cloudflareStreamPure";
import { createStreamClient, StreamApiError, type StreamClient } from "../services/cloudflareStream";
import { roomStreamMediaCol as col } from "../services/roomStreamMedia";

/**
 * Room stream media (Cloudflare Stream), mounted at /api/rooms.
 *
 * Owner (Settings -> HLS; Firebase auth, must own the room):
 *   GET    /:roomId/stream-media                    -> { configured, canUpload, items }
 *   POST   /:roomId/stream-media/uploads { name, sizeBytes } -> { item, uploadUrl }
 *   DELETE /:roomId/stream-media/:mediaId
 * In the room (Firebase auth + room access token; host, or co-host with canLayout):
 *   GET    /:roomId/stream-media/live               -> { items } (ready only)
 *   POST   /:roomId/stream-media/:mediaId/playback  -> { url, expiresAt }
 *
 * Uploading needs the owner's HLS plan feature; listing, playing and
 * deleting what already exists are always allowed. See lib/cloudflareStreamPure.ts.
 */
const router = Router();


// 20 upload links / 10 min per account (per process).
const uploadLimiter = new SlidingWindowLimiter({ windowMs: 10 * 60_000, max: 20 });
// Playback tokens hit Cloudflare's rate-limited /token API: 60 / 10 min per user.
const playbackLimiter = new SlidingWindowLimiter({ windowMs: 10 * 60_000, max: 60 });

function streamClient(res: any): StreamClient | null {
  const cfg = readStreamConfig();
  if (!cfg) {
    res.status(503).json({ error: "stream_media_not_configured" });
    return null;
  }
  return createStreamClient(cfg);
}

async function loadOwnedRoom(req: any, res: any): Promise<{ roomId: string; uid: string } | null> {
  const uid = String(req.user?.uid || "");
  const roomId = String(req.params.roomId || "").trim();
  if (!uid) {
    res.status(401).json({ error: "unauthorized" });
    return null;
  }
  if (!roomId || roomId.includes("/")) {
    res.status(400).json({ error: "roomId_required" });
    return null;
  }
  const snap = await db.collection("rooms").doc(roomId).get();
  if (!snap.exists) {
    res.status(404).json({ error: PERMISSION_ERRORS.ROOM_NOT_FOUND });
    return null;
  }
  if (String((snap.data() as any)?.ownerId || "") !== uid) {
    res.status(403).json({ error: PERMISSION_ERRORS.INSUFFICIENT_PERMISSIONS });
    return null;
  }
  return { roomId, uid };
}

/** In-room access: the token's room, host or co-host with canLayout. */
function liveAccess(req: any, res: any): RoomAccessClaims | null {
  const roomId = String(req.params.roomId || "").trim();
  const access = req.roomAccess as RoomAccessClaims | undefined;
  if (!access || !access.roomId) {
    res.status(401).json({ error: PERMISSION_ERRORS.ROOM_TOKEN_REQUIRED });
    return null;
  }
  if (access.roomId !== roomId) {
    res.status(403).json({ error: PERMISSION_ERRORS.ROOM_MISMATCH });
    return null;
  }
  if (!actorMay(access, access.permissions, "canLayout")) {
    res.status(403).json({ error: PERMISSION_ERRORS.INSUFFICIENT_PERMISSIONS });
    return null;
  }
  return access;
}

/**
 * Brings unfinished items up to date from Cloudflare (bounded per request).
 * Abandoned uploads (link expired) are marked failed and removed from Stream.
 */
async function refreshPending(client: StreamClient | null, docs: FirebaseFirestore.QueryDocumentSnapshot[]) {
  if (!client) return;
  const now = Date.now();
  const pending = docs.filter((d) => {
    const s = (d.data() as any)?.status;
    return s === "uploading" || s === "processing";
  });
  await Promise.all(
    pending.slice(0, 10).map(async (doc) => {
      const data = doc.data() as any;
      try {
        const video = await client.getVideo(String(data.cfUid || ""));
        if (!video) {
          if (isAbandonedUpload(data, now)) {
            await doc.ref.update({ status: "error", error: "The upload didn't finish.", updatedAt: now });
          }
          return;
        }
        const next = statusFromCloudflare(video);
        if (next.status === "uploading" && isAbandonedUpload(data, now)) {
          await client.deleteVideo(String(data.cfUid)).catch(() => undefined);
          await doc.ref.update({ status: "error", error: "The upload didn't finish.", updatedAt: now });
          return;
        }
        const patch: Record<string, unknown> = { status: next.status, updatedAt: now };
        if (next.durationSec) patch.durationSec = next.durationSec;
        if (next.pct !== null) patch.processingPct = next.pct;
        if (next.error) patch.error = next.error;
        if (next.status === "ready" && typeof video?.playback?.hls === "string") patch.playbackHls = video.playback.hls;
        if (next.status !== data.status || patch.durationSec !== data.durationSec || patch.processingPct !== data.processingPct) {
          await doc.ref.update(patch);
          Object.assign(data, patch);
        }
      } catch (e: any) {
        console.warn("[roomStreamMedia] status refresh failed", { mediaId: doc.id, error: String(e?.message || e) });
      }
    }),
  );
}

async function roomDocs(roomId: string) {
  return (await col().where("roomId", "==", roomId).get()).docs;
}

function sortedPublic(docs: FirebaseFirestore.QueryDocumentSnapshot[]) {
  return docs.map((d) => publicRoomMedia(d.id, d.data())).sort((a, b) => b.createdAt - a.createdAt);
}

// GET /api/rooms/:roomId/stream-media (owner, Settings)
router.get("/:roomId/stream-media", requireAuth as any, async (req: any, res) => {
  try {
    const room = await loadOwnedRoom(req, res);
    if (!room) return;
    const cfg = readStreamConfig();
    const client = cfg ? createStreamClient(cfg) : null;
    const docs = await roomDocs(room.roomId);
    await refreshPending(client, docs);
    const fresh = await roomDocs(room.roomId);
    const ent = await getEffectiveEntitlements(room.uid);
    const feature = checkFeature(ent, "hls");
    return res.json({
      configured: !!cfg,
      canUpload: !!cfg && feature.allowed,
      blockedReason: feature.allowed ? null : feature.code === LIMIT_ERRORS.FEATURE_DISABLED ? "platform" : "plan",
      items: sortedPublic(fresh),
    });
  } catch (err) {
    console.error("[roomStreamMedia] list error", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// POST /api/rooms/:roomId/stream-media/uploads { name, sizeBytes } -> { item, uploadUrl }
router.post(
  "/:roomId/stream-media/uploads",
  requireAuth as any,
  rateLimit([{ limiter: uploadLimiter, key: (req) => ((req as any).user?.uid ? `roommedia:${(req as any).user.uid}` : null) }]),
  async (req: any, res) => {
    try {
      const room = await loadOwnedRoom(req, res);
      if (!room) return;
      const client = streamClient(res);
      if (!client) return;
      const feature = checkFeature(await getEffectiveEntitlements(room.uid), "hls");
      if (!feature.allowed) {
        return res.status(403).json({
          error: feature.code === LIMIT_ERRORS.FEATURE_DISABLED ? LIMIT_ERRORS.FEATURE_DISABLED : "stream_media_not_in_plan",
        });
      }
      const docs = await roomDocs(room.roomId);
      const live = docs.filter((d) => (d.data() as any)?.status !== "error").length;
      const check = checkUploadRequest(req.body, live);
      if (!check.ok) return res.status(check.status).json({ error: check.error, details: check.details });

      const ref = col().doc();
      const now = Date.now();
      const { uploadUrl, cfUid } = await client.createTusUpload({
        sizeBytes: check.sizeBytes,
        metadata: buildTusMetadata({ name: check.name, now: new Date(now), roomId: room.roomId, mediaId: ref.id }),
        creator: room.uid,
      });
      const data = {
        roomId: room.roomId,
        ownerUid: room.uid,
        cfUid,
        name: check.name,
        sizeBytes: check.sizeBytes,
        status: "uploading",
        durationSec: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await ref.set(data);
      } catch (e) {
        // Don't leave an untracked (billed) video behind.
        await client.deleteVideo(cfUid).catch(() => undefined);
        throw e;
      }
      return res.status(201).json({ item: publicRoomMedia(ref.id, data), uploadUrl });
    } catch (err: any) {
      if (err instanceof StreamApiError) {
        console.warn("[roomStreamMedia] create upload failed", { status: err.status, code: err.code, message: err.message });
        return res.status(502).json({ error: "stream_upload_unavailable" });
      }
      console.error("[roomStreamMedia] create upload error", err);
      return res.status(500).json({ error: "server_error" });
    }
  },
);

// DELETE /api/rooms/:roomId/stream-media/:mediaId (owner)
router.delete("/:roomId/stream-media/:mediaId", requireAuth as any, async (req: any, res) => {
  try {
    const room = await loadOwnedRoom(req, res);
    if (!room) return;
    const mediaId = String(req.params.mediaId || "");
    if (!isMediaId(mediaId)) return res.status(400).json({ error: "invalid_media_id" });
    const ref = col().doc(mediaId);
    const snap = await ref.get();
    if (!snap.exists) return res.json({ ok: true, alreadyDeleted: true });
    const data = snap.data() as any;
    if (data?.roomId !== room.roomId) return res.status(404).json({ error: "not_found" });
    if (data?.cfUid) {
      const client = streamClient(res);
      if (!client) return;
      // Stream first: a record must never be dropped while its (billed) video remains.
      await client.deleteVideo(String(data.cfUid));
    }
    await ref.delete();
    return res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof StreamApiError) {
      console.warn("[roomStreamMedia] delete failed", { status: err.status, code: err.code });
      return res.status(502).json({ error: "stream_delete_failed" });
    }
    console.error("[roomStreamMedia] delete error", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// GET /api/rooms/:roomId/stream-media/live (in room) -> ready items
router.get("/:roomId/stream-media/live", requireAuth as any, requireRoomAccessToken as any, async (req: any, res) => {
  if (!liveAccess(req, res)) return;
  try {
    const roomId = String(req.params.roomId);
    const cfg = readStreamConfig();
    const docs = await roomDocs(roomId);
    await refreshPending(cfg ? createStreamClient(cfg) : null, docs);
    const items = sortedPublic(await roomDocs(roomId)).filter((i) => i.status === "ready");
    return res.json({ configured: !!cfg, items });
  } catch (err) {
    console.error("[roomStreamMedia] live list error", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// POST /api/rooms/:roomId/stream-media/:mediaId/playback (in room) -> { url, expiresAt }
router.post(
  "/:roomId/stream-media/:mediaId/playback",
  requireAuth as any,
  requireRoomAccessToken as any,
  rateLimit([{ limiter: playbackLimiter, key: (req) => ((req as any).user?.uid ? `roommediaplay:${(req as any).user.uid}` : null) }]),
  async (req: any, res) => {
    if (!liveAccess(req, res)) return;
    try {
      const roomId = String(req.params.roomId);
      const mediaId = String(req.params.mediaId || "");
      if (!isMediaId(mediaId)) return res.status(400).json({ error: "invalid_media_id" });
      const snap = await col().doc(mediaId).get();
      const data = snap.exists ? (snap.data() as any) : null;
      if (!data || data.roomId !== roomId) return res.status(404).json({ error: "not_found" });
      if (data.status !== "ready") return res.status(409).json({ error: "not_ready" });
      const client = streamClient(res);
      if (!client) return;
      const cfUid = String(data.cfUid || "");
      let hls = typeof data.playbackHls === "string" ? data.playbackHls : "";
      if (!hls) {
        const video = await client.getVideo(cfUid);
        if (!video) return res.status(410).json({ error: "media_gone" });
        hls = String(video?.playback?.hls || "");
      }
      const exp = playbackTokenExpiry(Date.now(), Number(data.durationSec) || null);
      const token = await client.createToken(cfUid, exp);
      const url = signedManifestUrl(hls, cfUid, token);
      if (!url) return res.status(502).json({ error: "stream_playback_unavailable" });
      return res.json({ url, expiresAt: exp * 1000 });
    } catch (err: any) {
      if (err instanceof StreamApiError) {
        console.warn("[roomStreamMedia] playback token failed", { status: err.status, code: err.code });
        return res.status(502).json({ error: "stream_playback_unavailable" });
      }
      console.error("[roomStreamMedia] playback error", err);
      return res.status(500).json({ error: "server_error" });
    }
  },
);

export default router;
