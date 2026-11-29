import { beforeEach, describe, expect, it } from "vitest";
import {
  getPlatformFlagsValue,
  platformFlagsFromResponse,
  setPlatformFlagsValue,
} from "../platformFlagsStore";

describe("platformFlagsFromResponse", () => {
  beforeEach(() => setPlatformFlagsValue({ audioMixerEnabled: true }, { fetchedAt: 1 }));

  it("returns nothing to publish when a response has no flags (regression: room token wiped Media/Mixer)", () => {
    // The room-token response used to omit platformFlags and the room
    // published `{}`, hiding the mixer until /me republished.
    for (const missing of [undefined, null, {}, [], "x"]) {
      expect(platformFlagsFromResponse(missing)).toBeNull();
    }
    const published = platformFlagsFromResponse(undefined);
    if (published) setPlatformFlagsValue(published);
    expect(getPlatformFlagsValue()).toEqual({ audioMixerEnabled: true });
  });

  it("passes real flags through", () => {
    expect(platformFlagsFromResponse({ audioMixerEnabled: false })).toEqual({ audioMixerEnabled: false });
  });
});
