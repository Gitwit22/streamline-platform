/**
 * Level metering helpers for the audio mixer (pure, unit-tested).
 *
 * The mixer engine (lib/audioMixer.ts) samples its meter taps; these helpers
 * turn the samples into dBFS and meter positions, hold peaks, and work out
 * what viewers actually hear from this host. "On stream" is decided from the
 * real published microphone (reported by useMixerBroadcast), not from the
 * mixer's switches alone.
 */
import type { BusId } from "./audioMixer";

export type LevelReading = { rms: number; peak: number };

export const SILENT: LevelReading = { rms: 0, peak: 0 };

/** Bottom of the meter scale; anything quieter reads as silence. */
export const METER_FLOOR_DB = -60;
/** A level above this (dBFS RMS) counts as "signal present". */
export const SIGNAL_THRESHOLD_DB = -50;
/** Peaks at or above this are shown as clipping. */
export const CLIP_DB = -0.5;

export function toDb(linear: number): number {
  if (!(linear > 0)) return -Infinity;
  return 20 * Math.log10(linear);
}

/** 0..1 position on a meter running from METER_FLOOR_DB to 0 dBFS. */
export function meterFraction(linear: number): number {
  const db = toDb(linear);
  if (!Number.isFinite(db) || db <= METER_FLOOR_DB) return 0;
  return Math.min(1, (db - METER_FLOOR_DB) / -METER_FLOOR_DB);
}

/** RMS and absolute peak of one block of samples. */
export function measureBlock(samples: ArrayLike<number>): LevelReading {
  const n = samples.length;
  if (!n) return SILENT;
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    sum += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return { rms: Math.sqrt(sum / n), peak };
}

export function hasSignal(reading: LevelReading): boolean {
  return toDb(reading.rms) > SIGNAL_THRESHOLD_DB;
}

/**
 * Peak-hold marker: jumps up instantly, holds for holdMs, then falls at
 * fallDbPerSec. Returns the new held peak (linear).
 */
export function nextPeakHold(
  prev: { value: number; at: number },
  peak: number,
  now: number,
  holdMs = 1200,
  fallDbPerSec = 20,
): { value: number; at: number } {
  if (peak >= prev.value) return { value: peak, at: now };
  const age = now - prev.at;
  if (age <= holdMs) return prev;
  const fallen = toDb(prev.value) - (fallDbPerSec * (age - holdMs)) / 1000;
  const value = Number.isFinite(fallen) ? Math.max(peak, 10 ** (fallen / 20)) : peak;
  return { value, at: prev.at };
}

/** What is actually published as this host's microphone (from useMixerBroadcast). */
export type StreamPublishState = {
  /** A microphone publication exists in the room. */
  micPublished: boolean;
  /** The published track is the mixer's stream output (mic + music). */
  carriesMix: boolean;
  /** The publication is muted (toolbar mic / host controls). */
  muted: boolean;
};

export const UNKNOWN_PUBLISH: StreamPublishState = { micPublished: false, carriesMix: false, muted: false };

export type OnAirKind = "mix" | "raw-mic" | "muted" | "not-published";

export type OnAirStatus = {
  kind: OnAirKind;
  /**
   * Which meter shows what viewers hear from you (null: nothing reaches
   * them). "rawMic" is the microphone before the mixer's fader and mute:
   * without the mix, that's exactly what's published.
   */
  source: "stream" | "rawMic" | null;
  message: string;
};

/** What viewers hear from this host right now, and which meter shows it. */
export function onAirStatus(publish: StreamPublishState, broadcasting: boolean): OnAirStatus {
  if (!publish.micPublished) {
    return {
      kind: "not-published",
      source: null,
      message: "Your mic isn't on in the room, so nothing from you reaches the stream.",
    };
  }
  if (publish.muted) {
    return { kind: "muted", source: null, message: "You're muted, so nothing from you reaches the stream." };
  }
  if (publish.carriesMix) {
    return { kind: "mix", source: "stream", message: "Viewers hear your mix (Stream column)." };
  }
  return {
    kind: "raw-mic",
    source: "rawMic",
    message: broadcasting
      ? "Switching to your mix…"
      : "Send mix to stream is off: viewers hear your mic only. Music and soundboard aren't on the stream.",
  };
}

/**
 * Whether a bus's audio reaches viewers through this host's microphone.
 * Guests and screen share reach the stream as their own tracks, never
 * through the mix.
 */
export function busOnStream(
  busId: BusId,
  routedToStream: boolean,
  status: OnAirStatus,
  streamLocked: boolean,
): boolean {
  if (status.kind === "mix") return routedToStream && !streamLocked;
  if (status.kind === "raw-mic") return busId === "localMicBus";
  return false;
}
