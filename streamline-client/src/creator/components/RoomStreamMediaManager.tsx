import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  ROOM_MEDIA_LIMITS,
  createRoomMediaUpload,
  deleteRoomMedia,
  formatBytes,
  formatDuration,
  listRoomMedia,
  uploadToStream,
  type RoomMediaItem,
  type RoomMediaList,
  type UploadHandle,
} from "../../lib/roomStreamMediaApi";

const POLL_MS = 5000;

type ActiveUpload = { id: string; name: string; pct: number; handle: UploadHandle };

function isVideo(file: File): boolean {
  return file.type.startsWith("video/") || /\.(mp4|mov|m4v|mkv|webm|avi|mts|m2ts|wmv|flv|mpg|mpeg|3gp)$/i.test(file.name);
}

/**
 * Settings -> HLS -> Stream media: videos for one room, uploaded straight to
 * Cloudflare Stream and converted for fast, smooth playback on stage. Only
 * this room's host (and co-hosts with layout permission) can play them.
 */
export default function RoomStreamMediaManager({ roomId, roomLabel }: { roomId: string; roomLabel?: string }) {
  const [list, setList] = useState<RoomMediaList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveUpload | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const queueRef = useRef<File[]>([]);
  const activeRef = useRef<ActiveUpload | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await listRoomMedia(roomId);
      setList(next);
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Couldn't load this room's media.");
    }
  }, [roomId]);

  // Initial load (and when the room changes); reload() serves Retry and polling.
  useEffect(() => {
    let cancelled = false;
    listRoomMedia(roomId)
      .then((next) => {
        if (cancelled) return;
        setList(next);
        setLoadError(null);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Couldn't load this room's media.");
      });
    return () => {
      cancelled = true;
    };
  }, [roomId]);

  // Poll while Cloudflare is still receiving / converting something.
  const pending = !!list?.items.some((i) => i.status === "uploading" || i.status === "processing");
  useEffect(() => {
    if (!pending) return;
    const id = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(id);
  }, [pending, reload]);

  // Leaving mid-upload would lose it.
  useEffect(() => {
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active]);

  const startNext = useCallback(async () => {
    if (activeRef.current) return;
    const file = queueRef.current.shift();
    if (!file) return;
    setError(null);
    let created: { item: RoomMediaItem; uploadUrl: string };
    try {
      created = await createRoomMediaUpload(roomId, file);
    } catch (e) {
      setError(`${file.name}: ${e instanceof Error ? e.message : "Couldn't start the upload."}`);
      queueRef.current = [];
      return;
    }
    const handle = uploadToStream(file, created.uploadUrl, (pct) => {
      if (activeRef.current?.id === created.item.id) {
        activeRef.current = { ...activeRef.current, pct };
        setActive(activeRef.current);
      }
    });
    activeRef.current = { id: created.item.id, name: file.name, pct: 0, handle };
    setActive(activeRef.current);
    setList((prev) => (prev ? { ...prev, items: [created.item, ...prev.items] } : prev));
    try {
      await handle.done;
    } catch (e) {
      setError(`${file.name}: ${e instanceof Error ? e.message : "Upload failed."}`);
      // Free the slot; Cloudflare discards the unfinished upload.
      await deleteRoomMedia(roomId, created.item.id).catch(() => undefined);
    } finally {
      activeRef.current = null;
      setActive(null);
      await reload();
      void startNext();
    }
  }, [roomId, reload]);

  const addFiles = (files: File[]) => {
    const good: File[] = [];
    for (const f of files) {
      if (!isVideo(f)) {
        setError(`${f.name}: only video files can be added.`);
        continue;
      }
      if (f.size > ROOM_MEDIA_LIMITS.maxBytes) {
        setError(`${f.name}: too large (20 GB max).`);
        continue;
      }
      if (f.size <= 0) {
        setError(`${f.name}: the file is empty.`);
        continue;
      }
      good.push(f);
    }
    queueRef.current.push(...good);
    void startNext();
  };

  const remove = async (item: RoomMediaItem) => {
    if (!window.confirm(`Delete “${item.name}”? It's removed from this room and from Cloudflare. This can't be undone.`)) return;
    setDeleting(item.id);
    setError(null);
    try {
      await deleteRoomMedia(roomId, item.id);
      setList((prev) => (prev ? { ...prev, items: prev.items.filter((i) => i.id !== item.id) } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't delete it.");
    } finally {
      setDeleting(null);
    }
  };

  if (!list && !loadError) return <div style={muted}>Loading stream media…</div>;
  if (!list) {
    return (
      <div style={{ display: "grid", gap: 8 }}>
        <div style={errBox}>{loadError}</div>
        <div>
          <button type="button" style={btn} onClick={() => void reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  const count = list.items.filter((i) => i.status !== "error").length;
  const full = count >= ROOM_MEDIA_LIMITS.perRoom;
  const canAdd = list.configured && list.canUpload && !full;

  return (
    <div style={{ display: "grid", gap: 10 }} data-testid="room-stream-media">
      <div style={{ fontSize: 13, color: "#94a3b8", lineHeight: 1.5 }}>
        Videos for {roomLabel ? <b style={{ color: "#e5e7eb" }}>{roomLabel}</b> : "this room"} only. They're converted for
        fast, smooth playback and show up in this room's Media panel for you and co-hosts with layout permission. Up to{" "}
        {ROOM_MEDIA_LIMITS.perRoom} videos, {ROOM_MEDIA_LIMITS.maxHours} hours and 20 GB each.
      </div>

      {!list.configured && (
        <div style={notice} data-testid="room-media-not-configured">
          Stream media isn't set up on this server yet (Cloudflare Stream credentials are missing).
        </div>
      )}
      {list.configured && !list.canUpload && (
        <div style={notice}>
          {list.blockedReason === "platform"
            ? "Adding stream media is temporarily disabled. Existing videos still play."
            : "Adding stream media is included with HLS plans. Existing videos still play."}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <input
          ref={fileRef}
          type="file"
          accept="video/*"
          multiple
          hidden
          aria-label="Add videos to this room"
          onChange={(e) => {
            addFiles(Array.from(e.target.files || []));
            e.target.value = "";
          }}
        />
        <button type="button" style={{ ...btnPrimary, opacity: canAdd ? 1 : 0.5 }} disabled={!canAdd} onClick={() => fileRef.current?.click()}>
          Add videos
        </button>
        <span style={muted}>
          {count}/{ROOM_MEDIA_LIMITS.perRoom}
          {full ? " (full)" : ""}
        </span>
      </div>

      {active && (
        <div style={uploadBox} data-testid="room-media-upload-progress">
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
            <span style={ellipsis}>Uploading {active.name}</span>
            <span style={{ fontVariantNumeric: "tabular-nums" }}>{active.pct}%</span>
          </div>
          <div style={barTrack}>
            <div style={{ ...barFill, width: `${active.pct}%` }} />
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={muted}>Keep this page open until the upload finishes.</span>
            <button type="button" style={linkBtn} onClick={() => active.handle.abort()}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && (
        <div style={errBox} role="alert">
          {error}
        </div>
      )}

      {list.items.length === 0 && !active && <div style={muted}>No videos for this room yet.</div>}
      <div style={{ display: "grid", gap: 6 }}>
        {list.items.map((item) => (
          <div key={item.id} style={row} data-testid="room-media-item" data-status={item.status}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ ...ellipsis, fontSize: 13, fontWeight: 700, color: "#e5e7eb" }} title={item.name}>
                {item.name}
              </div>
              <div style={{ fontSize: 11, color: "#9ca3af" }}>
                {[formatBytes(item.sizeBytes), formatDuration(item.durationSec)].filter(Boolean).join(" · ")}
              </div>
              {item.status === "error" && item.error && <div style={{ fontSize: 11, color: "#fca5a5" }}>{item.error}</div>}
            </div>
            <span style={statusChip(item.status)}>
              {item.status === "ready"
                ? "Ready"
                : item.status === "processing"
                  ? `Converting${item.processingPct ? ` ${Math.round(item.processingPct)}%` : "…"}`
                  : item.status === "uploading"
                    ? active?.id === item.id
                      ? "Uploading"
                      : "Waiting for upload"
                    : "Failed"}
            </span>
            <button
              type="button"
              style={{ ...linkBtn, color: "#fca5a5" }}
              disabled={deleting === item.id || active?.id === item.id}
              onClick={() => void remove(item)}
              aria-label={`Delete ${item.name}`}
            >
              {deleting === item.id ? "Deleting…" : "Delete"}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function statusChip(status: RoomMediaItem["status"]): CSSProperties {
  const c =
    status === "ready"
      ? { fg: "#bbf7d0", bg: "rgba(34,197,94,0.12)", bd: "rgba(34,197,94,0.4)" }
      : status === "error"
        ? { fg: "#fecaca", bg: "rgba(239,68,68,0.12)", bd: "rgba(239,68,68,0.4)" }
        : { fg: "#bfdbfe", bg: "rgba(59,130,246,0.12)", bd: "rgba(59,130,246,0.4)" };
  return {
    flexShrink: 0,
    padding: "2px 8px",
    borderRadius: 999,
    fontSize: 11,
    fontWeight: 700,
    color: c.fg,
    background: c.bg,
    border: `1px solid ${c.bd}`,
    whiteSpace: "nowrap",
  };
}
const muted: CSSProperties = { fontSize: 12, color: "#9ca3af" };
const ellipsis: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "8px 10px",
  borderRadius: 10,
  border: "1px solid rgba(255,255,255,0.08)",
  background: "rgba(255,255,255,0.02)",
};
const uploadBox: CSSProperties = { ...row, display: "grid", gap: 6, color: "#e5e7eb" };
const barTrack: CSSProperties = { height: 6, borderRadius: 999, background: "rgba(255,255,255,0.1)", overflow: "hidden" };
const barFill: CSSProperties = { height: "100%", background: "linear-gradient(90deg,#dc2626,#ef4444)", transition: "width 0.2s" };
const notice: CSSProperties = {
  padding: "10px 12px",
  borderRadius: 12,
  background: "rgba(245,158,11,0.10)",
  border: "1px solid rgba(245,158,11,0.35)",
  color: "#fde68a",
  fontSize: 13,
};
const errBox: CSSProperties = {
  padding: "8px 10px",
  borderRadius: 10,
  background: "rgba(239,68,68,0.12)",
  border: "1px solid rgba(239,68,68,0.35)",
  color: "#fca5a5",
  fontSize: 13,
};
const btn: CSSProperties = {
  padding: "8px 12px",
  borderRadius: 10,
  border: "1px solid rgba(148,163,184,0.4)",
  background: "rgba(15,23,42,0.6)",
  color: "#e5e7eb",
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
};
const btnPrimary: CSSProperties = { ...btn, border: "none", background: "linear-gradient(135deg,#dc2626,#ef4444)", color: "#fff", fontWeight: 700 };
const linkBtn: CSSProperties = { background: "none", border: "none", color: "#93c5fd", fontSize: 12, cursor: "pointer", padding: 0 };
