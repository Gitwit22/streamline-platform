import { useCallback, useEffect, useState, type CSSProperties } from "react";
import type { VideoDeck, VideoDeckState } from "../../lib/mediaVideo";
import {
  formatDuration,
  getRoomMediaPlaybackUrl,
  listLiveRoomMedia,
  type RoomMediaItem,
} from "../../lib/roomStreamMediaApi";

export const ROOM_MEDIA_STAGE_PREFIX = "room:";

/**
 * Media panel -> "This room's media": the room's stream media (Cloudflare
 * Stream, managed in Settings -> HLS) played on stage like any stage video.
 * Hidden when the server isn't set up or this person can't produce the room.
 */
export default function RoomMediaStageSection({
  roomId,
  roomAccessToken,
  deck,
  state,
}: {
  roomId: string;
  roomAccessToken: string;
  deck: VideoDeck;
  state: VideoDeckState;
}) {
  const [items, setItems] = useState<RoomMediaItem[] | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);

  const apply = useCallback((r: { configured: boolean; items: RoomMediaItem[] }) => {
    if (!r.configured) {
      setHidden(true);
      return;
    }
    setHidden(false);
    setItems(r.items);
    setLoadError(null);
  }, []);
  const fail = useCallback((e: unknown) => {
    const msg = e instanceof Error ? e.message : "";
    // No producer rights in this room: nothing to show.
    if (/permission/i.test(msg)) setHidden(true);
    else setLoadError(msg || "Couldn't load this room's media.");
  }, []);

  const load = useCallback(() => {
    if (!roomId || !roomAccessToken) return;
    listLiveRoomMedia(roomId, roomAccessToken).then(apply, fail);
  }, [roomId, roomAccessToken, apply, fail]);

  useEffect(() => {
    if (!roomId || !roomAccessToken) return;
    let cancelled = false;
    listLiveRoomMedia(roomId, roomAccessToken).then(
      (r) => {
        if (!cancelled) apply(r);
      },
      (e) => {
        if (!cancelled) fail(e);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [roomId, roomAccessToken, apply, fail]);

  if (hidden || !roomId || !roomAccessToken) return null;

  const play = async (item: RoomMediaItem) => {
    setOpening(item.id);
    try {
      const url = await getRoomMediaPlaybackUrl(roomId, item.id, roomAccessToken);
      await deck.playExternalOnStage({
        id: `${ROOM_MEDIA_STAGE_PREFIX}${item.id}`,
        name: item.name,
        url,
        refreshUrl: () => getRoomMediaPlaybackUrl(roomId, item.id, roomAccessToken).catch(() => null),
      });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Couldn't load this video.");
    } finally {
      setOpening(null);
    }
  };

  const starting = state.stage === "starting";

  return (
    <div data-testid="room-media-stage" style={box}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 800, color: "#e5e7eb" }}>This room's media</span>
        <button type="button" style={linkBtn} onClick={() => load()}>
          Refresh
        </button>
      </div>
      {loadError && (
        <div role="alert" style={{ fontSize: 11, color: "#fca5a5" }}>
          {loadError}
        </div>
      )}
      {items === null && !loadError && <div style={muted}>Loading…</div>}
      {items && items.length === 0 && (
        <div style={muted}>No videos for this room yet. Add them in Settings → HLS → Stream media.</div>
      )}
      {items?.map((item) => {
        const stageId = `${ROOM_MEDIA_STAGE_PREFIX}${item.id}`;
        const onStage = state.currentId === stageId && state.stage !== "off";
        return (
          <div key={item.id} data-testid="room-media-stage-item" style={{ ...row, borderColor: onStage ? "rgba(239,68,68,0.6)" : "rgba(255,255,255,0.08)" }}>
            <button
              type="button"
              style={{ ...smallBtn, color: onStage ? "#fca5a5" : "#86efac", borderColor: onStage ? "rgba(239,68,68,0.5)" : "rgba(34,197,94,0.5)" }}
              disabled={starting || !state.canPublish || opening !== null}
              onClick={() => void play(item)}
              title={`Play ${item.name} on stage`}
            >
              {onStage ? "● Live" : opening === item.id ? "Loading…" : "▶ Stage"}
            </button>
            <span style={{ ...ellipsis, flex: 1, fontSize: 12, color: onStage ? "#fecaca" : "#e5e7eb" }} title={item.name}>
              {item.name}
            </span>
            <span style={muted}>{formatDuration(item.durationSec)}</span>
          </div>
        );
      })}
    </div>
  );
}

const muted: CSSProperties = { fontSize: 11, color: "#94a3b8" };
const ellipsis: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const box: CSSProperties = {
  display: "grid",
  gap: 6,
  padding: 8,
  borderRadius: 8,
  border: "1px solid rgba(59,130,246,0.35)",
  background: "rgba(37,99,235,0.06)",
};
const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 6px",
  borderRadius: 6,
  border: "1px solid rgba(255,255,255,0.08)",
};
const smallBtn: CSSProperties = {
  padding: "2px 6px",
  borderRadius: 6,
  border: "1px solid rgba(148,163,184,0.4)",
  background: "transparent",
  fontSize: 11,
  fontWeight: 700,
  cursor: "pointer",
};
const linkBtn: CSSProperties = { background: "none", border: "none", color: "#93c5fd", fontSize: 11, cursor: "pointer", padding: 0 };
