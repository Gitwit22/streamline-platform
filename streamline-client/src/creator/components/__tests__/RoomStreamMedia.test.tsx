import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RoomMediaItem, RoomMediaList } from "../../../lib/roomStreamMediaApi";

const api = vi.hoisted(() => ({
  listRoomMedia: vi.fn(),
  createRoomMediaUpload: vi.fn(),
  deleteRoomMedia: vi.fn(async () => ({ ok: true })),
  listLiveRoomMedia: vi.fn(),
  getRoomMediaPlaybackUrl: vi.fn(async () => "https://customer-x.cloudflarestream.com/TOKEN/manifest/video.m3u8"),
  uploadToStream: vi.fn(),
}));
vi.mock("../../../lib/roomStreamMediaApi", async (orig) => {
  const actual = await orig<typeof import("../../../lib/roomStreamMediaApi")>();
  return { ...actual, ...api };
});

import RoomStreamMediaManager from "../RoomStreamMediaManager";
import RoomMediaStageSection from "../RoomMediaStageSection";
import type { VideoDeck, VideoDeckState } from "../../../lib/mediaVideo";

function item(over: Partial<RoomMediaItem> = {}): RoomMediaItem {
  return { id: "m1", name: "Intro.mp4", sizeBytes: 5_000_000, status: "ready", durationSec: 95, processingPct: 100, error: null, createdAt: 1, ...over };
}
const list = (over: Partial<RoomMediaList> = {}): RoomMediaList => ({ configured: true, canUpload: true, blockedReason: null, items: [], ...over });
const video = (name = "clip.mp4") => new File([new Uint8Array(8)], name, { type: "video/mp4" });

describe("RoomStreamMediaManager (Settings -> HLS)", () => {
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset?.());
    api.deleteRoomMedia.mockResolvedValue({ ok: true });
  });
  afterEach(() => cleanup());

  it("explains when the server isn't configured and disables adding", async () => {
    api.listRoomMedia.mockResolvedValue(list({ configured: false, canUpload: false }));
    render(<RoomStreamMediaManager roomId="r1" />);
    expect(await screen.findByTestId("room-media-not-configured")).toBeTruthy();
    expect((screen.getByText("Add videos") as HTMLButtonElement).disabled).toBe(true);
  });

  it("explains the plan gate but still lists existing videos", async () => {
    api.listRoomMedia.mockResolvedValue(list({ canUpload: false, blockedReason: "plan", items: [item()] }));
    render(<RoomStreamMediaManager roomId="r1" />);
    expect(await screen.findByText(/included with HLS plans/)).toBeTruthy();
    expect(screen.getAllByTestId("room-media-item")).toHaveLength(1);
  });

  it("uploads: creates the upload, sends the file to Cloudflare with progress, then refreshes", async () => {
    let finish!: () => void;
    let progress!: (pct: number) => void;
    api.listRoomMedia.mockResolvedValueOnce(list()).mockResolvedValue(list({ items: [item({ status: "processing", processingPct: 10 })] }));
    api.createRoomMediaUpload.mockResolvedValue({ item: item({ status: "uploading" }), uploadUrl: "https://upload.cloudflarestream.com/tus/x" });
    api.uploadToStream.mockImplementation((_f: File, _u: string, onProgress: (p: number) => void) => {
      progress = onProgress;
      return { abort: vi.fn(), done: new Promise<void>((r) => (finish = r)) };
    });
    render(<RoomStreamMediaManager roomId="r1" />);
    await screen.findByText("Add videos");
    fireEvent.change(screen.getByLabelText("Add videos to this room"), { target: { files: [video()] } });

    await waitFor(() => expect(api.uploadToStream).toHaveBeenCalled());
    expect(api.createRoomMediaUpload).toHaveBeenCalledWith("r1", expect.objectContaining({ name: "clip.mp4" }));
    expect(api.uploadToStream.mock.calls[0][1]).toBe("https://upload.cloudflarestream.com/tus/x");
    act(() => progress(42));
    expect((await screen.findByTestId("room-media-upload-progress")).textContent).toMatch(/42%/);

    await act(async () => finish());
    await waitFor(() => expect(screen.queryByTestId("room-media-upload-progress")).toBeNull());
    expect(screen.getByTestId("room-media-item").dataset.status).toBe("processing");
    expect(screen.getByText(/Converting 10%/)).toBeTruthy();
  });

  it("a failed upload shows why and frees the slot", async () => {
    api.listRoomMedia.mockResolvedValue(list());
    api.createRoomMediaUpload.mockResolvedValue({ item: item({ id: "m9", status: "uploading" }), uploadUrl: "https://u" });
    api.uploadToStream.mockImplementation(() => ({ abort: vi.fn(), done: Promise.reject(new Error("Upload failed: network")) }));
    render(<RoomStreamMediaManager roomId="r1" />);
    await screen.findByText("Add videos");
    fireEvent.change(screen.getByLabelText("Add videos to this room"), { target: { files: [video()] } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Upload failed: network/);
    await waitFor(() => expect(api.deleteRoomMedia).toHaveBeenCalledWith("r1", "m9"));
  });

  it("rejects non-video files before asking the server", async () => {
    api.listRoomMedia.mockResolvedValue(list());
    render(<RoomStreamMediaManager roomId="r1" />);
    await screen.findByText("Add videos");
    fireEvent.change(screen.getByLabelText("Add videos to this room"), {
      target: { files: [new File(["x"], "notes.pdf", { type: "application/pdf" })] },
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(/only video files/);
    expect(api.createRoomMediaUpload).not.toHaveBeenCalled();
  });

  it("deletes after confirmation", async () => {
    api.listRoomMedia.mockResolvedValue(list({ items: [item()] }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<RoomStreamMediaManager roomId="r1" />);
    fireEvent.click(await screen.findByLabelText("Delete Intro.mp4"));
    await waitFor(() => expect(screen.queryByTestId("room-media-item")).toBeNull());
    expect(api.deleteRoomMedia).toHaveBeenCalledWith("r1", "m1");
    confirm.mockRestore();
  });
});

describe("RoomMediaStageSection (Media panel)", () => {
  const baseState = { stage: "off", currentId: null, canPublish: true } as unknown as VideoDeckState;
  beforeEach(() => Object.values(api).forEach((f) => f.mockReset?.()));
  afterEach(() => cleanup());

  it("plays a room video on stage with a signed URL that can be refreshed", async () => {
    api.listLiveRoomMedia.mockResolvedValue({ configured: true, items: [item()] });
    api.getRoomMediaPlaybackUrl.mockResolvedValue("https://customer-x.cloudflarestream.com/T1/manifest/video.m3u8");
    const deck = { playExternalOnStage: vi.fn(async () => {}) } as unknown as VideoDeck;
    render(<RoomMediaStageSection roomId="r1" roomAccessToken="rat" deck={deck} state={baseState} />);
    fireEvent.click(await screen.findByTitle("Play Intro.mp4 on stage"));
    await waitFor(() => expect(deck.playExternalOnStage).toHaveBeenCalled());
    const src = (deck.playExternalOnStage as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(src).toMatchObject({ id: "room:m1", name: "Intro.mp4", url: "https://customer-x.cloudflarestream.com/T1/manifest/video.m3u8" });
    expect(api.getRoomMediaPlaybackUrl).toHaveBeenCalledWith("r1", "m1", "rat");
    api.getRoomMediaPlaybackUrl.mockResolvedValue("https://customer-x.cloudflarestream.com/T2/manifest/video.m3u8");
    expect(await src.refreshUrl()).toMatch(/T2/);
  });

  it("is hidden for people who can't produce this room, or when not configured", async () => {
    api.listLiveRoomMedia.mockRejectedValue(new Error("You don't have permission to do that in this room."));
    const deck = { playExternalOnStage: vi.fn() } as unknown as VideoDeck;
    const { container } = render(<RoomMediaStageSection roomId="r1" roomAccessToken="rat" deck={deck} state={baseState} />);
    await waitFor(() => expect(container.innerHTML).toBe(""));
    cleanup();
    api.listLiveRoomMedia.mockResolvedValue({ configured: false, items: [] });
    const r2 = render(<RoomMediaStageSection roomId="r1" roomAccessToken="rat" deck={deck} state={baseState} />);
    await waitFor(() => expect(r2.container.innerHTML).toBe(""));
  });

  it("points to Settings when the room has no media yet, and marks what's live", async () => {
    api.listLiveRoomMedia.mockResolvedValue({ configured: true, items: [] });
    const deck = { playExternalOnStage: vi.fn() } as unknown as VideoDeck;
    render(<RoomMediaStageSection roomId="r1" roomAccessToken="rat" deck={deck} state={baseState} />);
    expect(await screen.findByText(/Settings → HLS → Stream media/)).toBeTruthy();
    cleanup();
    api.listLiveRoomMedia.mockResolvedValue({ configured: true, items: [item()] });
    render(
      <RoomMediaStageSection roomId="r1" roomAccessToken="rat" deck={deck} state={{ ...baseState, stage: "live", currentId: "room:m1" } as VideoDeckState} />,
    );
    expect(await screen.findByText("● Live")).toBeTruthy();
  });
});
