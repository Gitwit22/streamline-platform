import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import MixerLevels from "../MixerLevels";
import type { AudioMixer, BusId, BusState } from "../../../lib/audioMixer";
import type { LevelReading, StreamPublishState } from "../../../lib/audioLevels";

const loud: LevelReading = { rms: 0.2, peak: 0.5 };
const quiet: LevelReading = { rms: 0, peak: 0 };

function bus(stream: boolean): BusState {
  return { gain: 1, muted: false, solo: false, duckingPriority: 0, outputs: { monitor: true, program: true, stream } };
}
const BUSES: Record<BusId, BusState> = {
  guestBus: bus(false),
  localMicBus: bus(true),
  screenShareBus: bus(false),
  musicBus: bus(true),
  masterBus: bus(true),
};

function fakeMixer(publish: StreamPublishState, streamOut: LevelReading, rawMic: LevelReading) {
  const listeners = new Set<(s: StreamPublishState) => void>();
  let current = publish;
  return {
    mixer: {
      getStreamPublishState: () => current,
      subscribeStreamPublish: (fn: (s: StreamPublishState) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getAudioContext: () => ({ state: "running" }),
      getLevels: () => ({
        buses: { guestBus: quiet, localMicBus: loud, screenShareBus: quiet, musicBus: loud, masterBus: quiet },
        outputs: { monitor: loud, program: loud, stream: streamOut },
      }),
      getSourceLevel: () => rawMic,
      resume: vi.fn(),
    } as unknown as AudioMixer,
    emit(next: StreamPublishState) {
      current = next;
      listeners.forEach((l) => l(next));
    },
  };
}

describe("MixerLevels", () => {
  afterEach(() => cleanup());

  it("mix on air: Stream meter drives the on-air box; music marked on stream", () => {
    const { mixer } = fakeMixer({ micPublished: true, carriesMix: true, muted: false }, loud, loud);
    render(<MixerLevels mixer={mixer} buses={BUSES} broadcasting />);
    const onAir = screen.getByTestId("mixer-on-air");
    expect(onAir.dataset.kind).toBe("mix");
    expect(onAir.dataset.signal).toBe("yes");
    expect(screen.getByTestId("mixer-level-musicBus").dataset.onStream).toBe("yes");
    expect(screen.getByTestId("mixer-level-guestBus").dataset.onStream).toBe("no");
  });

  it("mix off: music is marked not on stream, and the raw mic decides the signal", () => {
    const { mixer } = fakeMixer({ micPublished: true, carriesMix: false, muted: false }, quiet, loud);
    render(<MixerLevels mixer={mixer} buses={BUSES} broadcasting={false} />);
    expect(screen.getByTestId("mixer-on-air").dataset.kind).toBe("raw-mic");
    expect(screen.getByTestId("mixer-on-air").dataset.signal).toBe("yes");
    expect(screen.getByTestId("mixer-level-musicBus").dataset.onStream).toBe("no");
    expect(screen.getByTestId("mixer-level-localMicBus").dataset.onStream).toBe("yes");
  });

  it("follows the room: muting takes everything off air", () => {
    const fake = fakeMixer({ micPublished: true, carriesMix: true, muted: false }, loud, loud);
    render(<MixerLevels mixer={fake.mixer} buses={BUSES} broadcasting />);
    act(() => fake.emit({ micPublished: true, carriesMix: true, muted: true }));
    expect(screen.getByTestId("mixer-on-air").dataset.kind).toBe("muted");
    expect(screen.getByText("NOT ON AIR")).toBeTruthy();
    expect(screen.getByTestId("mixer-level-musicBus").dataset.onStream).toBe("no");
  });

  it("warns when what should be on air has been silent for a few seconds", () => {
    vi.useFakeTimers();
    try {
      const { mixer } = fakeMixer({ micPublished: true, carriesMix: true, muted: false }, quiet, loud);
      render(<MixerLevels mixer={mixer} buses={BUSES} broadcasting />);
      expect(screen.queryByText("NO SIGNAL")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(screen.getByText("NO SIGNAL")).toBeTruthy();
      expect(screen.getByTestId("mixer-on-air").textContent).toMatch(/Nothing is reaching the stream/);
    } finally {
      vi.useRealTimers();
    }
  });
});
