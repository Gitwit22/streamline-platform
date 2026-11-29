import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  BUS_LABELS,
  STREAM_LOCKED_BUSES,
  type AudioMixer,
  type BusId,
  type BusState,
  type MixerLevels as Levels,
} from "../../lib/audioMixer";
import {
  CLIP_DB,
  METER_FLOOR_DB,
  SILENT,
  busOnStream,
  hasSignal,
  meterFraction,
  nextPeakHold,
  onAirStatus,
  toDb,
  type LevelReading,
  type StreamPublishState,
} from "../../lib/audioLevels";
import { HOST_RAW_MIC_KEY } from "../hooks/useMixerBroadcast";

const POLL_MS = 66; // ~15 updates a second is plenty for a meter
const NO_SIGNAL_WARN_MS = 3000;

const INPUTS: BusId[] = ["localMicBus", "musicBus", "guestBus", "screenShareBus"];

type Snapshot = { levels: Levels; rawMic: LevelReading; suspended: boolean; noSignal: boolean };

const EMPTY: Snapshot = {
  levels: {
    buses: { guestBus: SILENT, localMicBus: SILENT, screenShareBus: SILENT, musicBus: SILENT, masterBus: SILENT },
    outputs: { monitor: SILENT, program: SILENT, stream: SILENT },
  },
  rawMic: SILENT,
  suspended: false,
  noSignal: false,
};

/**
 * Mixer "Levels" panel: what viewers actually hear from you (decided from
 * the real published mic, not the switches), a meter per input marked
 * on / not on stream, and the three outputs.
 */
export default function MixerLevels({
  mixer,
  buses,
  broadcasting,
}: {
  mixer: AudioMixer;
  buses: Record<BusId, BusState>;
  broadcasting: boolean;
}) {
  const [snap, setSnap] = useState<Snapshot>(EMPTY);
  const [publish, setPublish] = useState<StreamPublishState>(() => mixer.getStreamPublishState());

  useEffect(() => mixer.subscribeStreamPublish(setPublish), [mixer]);

  const status = onAirStatus(publish, broadcasting);
  const onAir = status.source === "stream" ? snap.levels.outputs.stream : status.source === "rawMic" ? snap.rawMic : SILENT;
  const onAirHasSignal = hasSignal(onAir);

  // The poller reads the current on-air source through a ref.
  const sourceRef = useRef(status.source);
  useEffect(() => {
    sourceRef.current = status.source;
  }, [status.source]);

  useEffect(() => {
    let silentSince: number | null = null;
    const read = () => {
      const ctx = mixer.getAudioContext();
      const levels = mixer.getLevels();
      const rawMic = mixer.getSourceLevel(HOST_RAW_MIC_KEY);
      // How long has what should be on air been silent?
      const source = sourceRef.current;
      const reading = source === "stream" ? levels.outputs.stream : source === "rawMic" ? rawMic : null;
      const now = Date.now();
      if (!reading || hasSignal(reading)) silentSince = null;
      else if (silentSince === null) silentSince = now;
      setSnap({
        levels,
        rawMic,
        suspended: !!ctx && ctx.state === "suspended",
        noSignal: silentSince !== null && now - silentSince >= NO_SIGNAL_WARN_MS,
      });
    };
    read();
    const id = setInterval(read, POLL_MS);
    return () => clearInterval(id);
  }, [mixer]);
  const noSignalWarning = snap.noSignal && status.source !== null && !onAirHasSignal;

  const tone = status.source === null ? "off" : onAirHasSignal ? "ok" : noSignalWarning ? "warn" : "idle";

  return (
    <div data-testid="mixer-levels" style={panel}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={sectionTitle}>Levels</div>
        {snap.suspended && (
          <button type="button" style={smallBtn} onClick={() => void mixer.resume()} data-testid="mixer-levels-resume">
            Start meters
          </button>
        )}
      </div>

      <div style={onAirBox(tone)} data-testid="mixer-on-air" data-kind={status.kind} data-signal={onAirHasSignal ? "yes" : "no"}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: "0.7rem", fontWeight: 800, color: "#e5e7eb" }}>On stream (what viewers hear from you)</span>
          <span style={badge(tone)}>
            {tone === "ok" ? "SIGNAL" : tone === "off" ? "NOT ON AIR" : tone === "warn" ? "NO SIGNAL" : "QUIET"}
          </span>
        </div>
        <Meter reading={onAir} height={12} label="On stream" />
        <div style={{ fontSize: "0.62rem", color: "#cbd5e1", lineHeight: 1.4 }}>
          {status.message}
          {noSignalWarning &&
            (status.source === "stream"
              ? " Nothing is reaching the stream: check the Stream column, the faders and mute buttons."
              : " Your mic isn't picking anything up: check the mic in the room's control bar.")}
        </div>
      </div>

      <div style={{ display: "grid", gap: 6 }}>
        {INPUTS.map((busId) => {
          const on = busOnStream(busId, buses[busId].outputs.stream, status, STREAM_LOCKED_BUSES.has(busId));
          const note =
            busId === "guestBus" || busId === "screenShareBus"
              ? "Sent separately"
              : on
                ? "On stream"
                : "Not on stream";
          return (
            <div key={busId} style={row} data-testid={`mixer-level-${busId}`} data-on-stream={on ? "yes" : "no"}>
              <span style={rowLabel}>{BUS_LABELS[busId]}</span>
              <Meter reading={snap.levels.buses[busId]} height={8} label={BUS_LABELS[busId]} />
              <span
                style={chip(on)}
                title={
                  busId === "guestBus" || busId === "screenShareBus"
                    ? "Reaches the stream as its own track, not through your mix"
                    : note
                }
              >
                {note}
              </span>
            </div>
          );
        })}
      </div>

      <div style={{ display: "grid", gap: 6, paddingTop: 6, borderTop: "1px solid rgba(55,65,81,0.6)" }}>
        {(
          [
            ["monitor", "Monitor (headphones)"],
            ["program", "Program (local recording)"],
            ["stream", "Stream output"],
          ] as const
        ).map(([key, label]) => (
          <div key={key} style={row} data-testid={`mixer-level-out-${key}`}>
            <span style={rowLabel}>{label}</span>
            <Meter reading={snap.levels.outputs[key]} height={8} label={label} />
            <span style={{ width: 92 }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Horizontal meter: RMS bar, held peak marker, clip light and dB readout. */
function Meter({ reading, height, label }: { reading: LevelReading; height: number; label: string }) {
  const [hold, setHold] = useState({ value: 0, at: 0 });
  const holdRef = useRef(hold);
  useEffect(() => {
    const next = nextPeakHold(holdRef.current, reading.peak, Date.now());
    if (next !== holdRef.current) {
      holdRef.current = next;
      setHold(next);
    }
  }, [reading.peak]);

  const rmsDb = toDb(reading.rms);
  const clipping = toDb(reading.peak) >= CLIP_DB;
  const fill = meterFraction(reading.rms);
  const peakPos = meterFraction(hold.value);
  const readout = Number.isFinite(rmsDb) && rmsDb > METER_FLOOR_DB ? `${Math.round(rmsDb)} dB` : "—";

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
      <div
        role="meter"
        aria-label={`${label} level`}
        aria-valuemin={METER_FLOOR_DB}
        aria-valuemax={0}
        aria-valuenow={Number.isFinite(rmsDb) ? Math.max(METER_FLOOR_DB, Math.round(rmsDb)) : METER_FLOOR_DB}
        style={{ position: "relative", flex: 1, height, borderRadius: 3, background: "rgba(255,255,255,0.08)", overflow: "hidden" }}
      >
        {/* Full-width gradient clipped to the level, so colours stay fixed to the dB scale. */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: meterGradient,
            clipPath: `inset(0 ${(1 - fill) * 100}% 0 0)`,
            transition: "clip-path 60ms linear",
          }}
        />
        {peakPos > 0 && (
          <div style={{ position: "absolute", top: 0, bottom: 0, left: `calc(${peakPos * 100}% - 1px)`, width: 2, background: "#f8fafc" }} />
        )}
      </div>
      <span
        aria-hidden
        title={clipping ? "Clipping: lower this level" : undefined}
        style={{ width: 7, height: 7, borderRadius: "50%", background: clipping ? "#ef4444" : "rgba(255,255,255,0.12)", flexShrink: 0 }}
      />
      <span style={{ width: 40, textAlign: "right", fontSize: "0.6rem", color: "#9ca3af", fontVariantNumeric: "tabular-nums" }}>{readout}</span>
    </div>
  );
}

// -60 dB .. 0 dB: green to -18, yellow to -6, red above.
const meterGradient = "linear-gradient(90deg, #16a34a 0%, #22c55e 70%, #eab308 70%, #eab308 90%, #ef4444 90%)";

type Tone = "ok" | "warn" | "idle" | "off";
const TONE: Record<Tone, { border: string; bg: string; badge: string }> = {
  ok: { border: "rgba(34,197,94,0.55)", bg: "rgba(22,163,74,0.10)", badge: "#16a34a" },
  warn: { border: "rgba(245,158,11,0.7)", bg: "rgba(245,158,11,0.10)", badge: "#d97706" },
  idle: { border: "rgba(96,165,250,0.45)", bg: "rgba(37,99,235,0.08)", badge: "#2563eb" },
  off: { border: "rgba(55,65,81,0.7)", bg: "rgba(15,23,42,0.6)", badge: "#4b5563" },
};
function onAirBox(tone: Tone): CSSProperties {
  return { display: "grid", gap: 6, padding: "0.55rem 0.65rem", borderRadius: "0.5rem", border: `1px solid ${TONE[tone].border}`, background: TONE[tone].bg };
}
function badge(tone: Tone): CSSProperties {
  return { padding: "1px 6px", borderRadius: 999, fontSize: "0.55rem", fontWeight: 800, color: "#fff", background: TONE[tone].badge, whiteSpace: "nowrap" };
}
function chip(on: boolean): CSSProperties {
  return {
    width: 92,
    textAlign: "center",
    fontSize: "0.55rem",
    fontWeight: 700,
    padding: "2px 4px",
    borderRadius: 999,
    color: on ? "#bbf7d0" : "#9ca3af",
    background: on ? "rgba(22,163,74,0.18)" : "rgba(55,65,81,0.5)",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  };
}
const panel: CSSProperties = {
  display: "grid",
  gap: 8,
  padding: "0.6rem 0.7rem",
  borderRadius: "0.5rem",
  border: "1px solid rgba(55,65,81,0.6)",
  background: "rgba(15,23,42,0.55)",
};
const sectionTitle: CSSProperties = { fontSize: "0.65rem", fontWeight: 800, color: "#a78bfa", textTransform: "uppercase", letterSpacing: "0.1em" };
const row: CSSProperties = { display: "flex", alignItems: "center", gap: 8, minWidth: 0 };
const rowLabel: CSSProperties = { width: 128, flexShrink: 0, fontSize: "0.65rem", color: "#d1d5db", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const smallBtn: CSSProperties = {
  padding: "2px 8px",
  borderRadius: 6,
  border: "1px solid rgba(139,92,246,0.5)",
  background: "rgba(139,92,246,0.15)",
  color: "#ddd6fe",
  fontSize: "0.6rem",
  fontWeight: 700,
  cursor: "pointer",
};
