/**
 * Room stream media records (Firestore) and account-purge cleanup.
 * Routes: routes/roomStreamMedia.ts; rules: lib/cloudflareStreamPure.ts.
 */
import { firestore as db } from "../firebaseAdmin";
import { ROOM_STREAM_MEDIA_COLLECTION, readStreamConfig } from "../lib/cloudflareStreamPure";
import { createStreamClient } from "./cloudflareStream";

export function roomStreamMediaCol() {
  return db.collection(ROOM_STREAM_MEDIA_COLLECTION);
}

/** Account purge: remove every room stream media item an owner has (Stream first). */
export async function purgeOwnerRoomStreamMedia(ownerUid: string, limit = 200): Promise<{ deleted: number; more: boolean }> {
  const snap = await roomStreamMediaCol().where("ownerUid", "==", ownerUid).limit(limit).get();
  if (snap.empty) return { deleted: 0, more: false };
  const cfg = readStreamConfig();
  const needsStream = snap.docs.some((d) => !!(d.data() as any)?.cfUid);
  if (needsStream && !cfg) throw new Error("stream media purge: Cloudflare Stream is not configured");
  const client = cfg ? createStreamClient(cfg) : null;
  let deleted = 0;
  for (const doc of snap.docs) {
    const cfUid = String((doc.data() as any)?.cfUid || "");
    if (cfUid && client) await client.deleteVideo(cfUid);
    await doc.ref.delete();
    deleted += 1;
  }
  return { deleted, more: snap.size >= limit };
}

