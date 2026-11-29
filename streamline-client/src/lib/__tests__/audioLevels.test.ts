import { describe, expect, it } from "vitest";
import {
  busOnStream,
  hasSignal,
  measureBlock,
  meterFraction,
  nextPeakHold,
  onAirStatus,
  toDb,
} from "../audioLevels";

describe("level math", () => {
  it("converts to dBFS and meter position", () => {
    expect(toDb(1)).toBeCloseTo(0);
    expect(toDb(0.5)).toBeCloseTo(-6.02, 1);
    expect(toDb(0)).toBe(-Infinity);
    expect(meterFraction(1)).toBe(1);
    expect(meterFraction(0.001)).toBe(0); // -60 dB = floor
    expect(meterFraction(10 ** (-30 / 20))).toBeCloseTo(0.5);
  });

  it("measures RMS and peak of a block", () => {
    expect(measureBlock([0.5, -0.5, 0.5, -0.5])).toEqual({ rms: 0.5, peak: 0.5 });
    expect(measureBlock([0, -0.9, 0.1])).toMatchObject({ peak: 0.9 });
    expect(measureBlock([])).toEqual({ rms: 0, peak: 0 });
    expect(hasSignal({ rms: 0.01, peak: 0.02 })).toBe(true); // -40 dB
    expect(hasSignal({ rms: 0.001, peak: 0.002 })).toBe(false); // -60 dB
  });

  it("holds the peak, then lets it fall", () => {
    const held = nextPeakHold({ value: 0, at: 0 }, 0.8, 1000);
    expect(held).toEqual({ value: 0.8, at: 1000 });
    expect(nextPeakHold(held, 0.1, 1500)).toBe(held); // still holding
    const falling = nextPeakHold(held, 0.01, 3200); // 1 s past the hold, 20 dB/s
    expect(toDb(falling.value)).toBeCloseTo(toDb(0.8) - 20, 0);
    // Never drops below the live peak.
    expect(nextPeakHold(held, 0.5, 9000).value).toBe(0.5);
  });
});

describe("what viewers hear", () => {
  const published = { micPublished: true, carriesMix: false, muted: false };

  it("mix on: the Stream output is on air", () => {
    const s = onAirStatus({ ...published, carriesMix: true }, true);
    expect(s).toMatchObject({ kind: "mix", source: "stream" });
    expect(busOnStream("musicBus", true, s, false)).toBe(true);
    expect(busOnStream("musicBus", false, s, false)).toBe(false); // Stream column off
    expect(busOnStream("guestBus", true, s, true)).toBe(false); // never through the mix
  });

  it("mix off: only the raw mic is on air, music isn't", () => {
    const s = onAirStatus(published, false);
    expect(s).toMatchObject({ kind: "raw-mic", source: "rawMic" });
    expect(s.message).toMatch(/Music and soundboard aren't on the stream/);
    expect(busOnStream("localMicBus", true, s, false)).toBe(true);
    expect(busOnStream("musicBus", true, s, false)).toBe(false);
  });

  it("switch requested but the published track isn't the mix yet: trust the room, not the switch", () => {
    expect(onAirStatus(published, true)).toMatchObject({ kind: "raw-mic", message: "Switching to your mix…" });
  });

  it("muted or no mic: nothing is on air", () => {
    const muted = onAirStatus({ ...published, carriesMix: true, muted: true }, true);
    expect(muted).toMatchObject({ kind: "muted", source: null });
    expect(busOnStream("localMicBus", true, muted, false)).toBe(false);
    expect(onAirStatus({ micPublished: false, carriesMix: false, muted: false }, true)).toMatchObject({
      kind: "not-published",
      source: null,
    });
  });
});
