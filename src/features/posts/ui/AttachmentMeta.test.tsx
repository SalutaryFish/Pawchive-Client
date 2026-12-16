import { act, render } from "@testing-library/react";
import { usePlayerStore } from "../../player/model/store";
import { describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import type { Attachment } from "../../../shared/types";
import { AttachmentMeta } from "./AttachmentMeta";

vi.mock("../../../shared/api", () => ({
  api: { getMediaSize: vi.fn().mockResolvedValue(null), getImageDimensions: vi.fn().mockResolvedValue(null) },
}));

const attachment: Attachment = {
  url: "https://file.pawchive.pw/data/clip.mp4", path: "clip.mp4", name: "Clip",
  provider: "pawchive", kind: "video", ext: "mp4", previewOnly: false, thumbnailUrl: null,
};

describe("attachment dimensions", () => {
  it("releases background video probes during playback and resumes them on pause", () => {
    const create = vi.spyOn(document, "createElement");
    const videos = () => create.mock.results.map(({ value }) => value)
      .filter((value) => value instanceof HTMLVideoElement);
    try {
      render(<AttachmentMeta attachment={attachment} />);
      const first = videos()[0];
      expect(first.src).toBe(attachment.url);
      act(() => usePlayerStore.getState().setPlaying(true));
      expect(first.hasAttribute("src")).toBe(false);
      expect(videos()).toHaveLength(1);
      act(() => usePlayerStore.getState().setPlaying(false));
      expect(videos()[1].src).toBe(attachment.url);
    } finally {
      act(() => usePlayerStore.getState().setPlaying(false));
      create.mockRestore();
    }
  });

  it("skips unavailable media", () => {
    render(<AttachmentMeta attachment={{ ...attachment, unavailable: true, kind: "image" }} />);
    expect(api.getImageDimensions).not.toHaveBeenCalled();
  });

  it("releases a pending video decoder when unmounted", () => {
    const create = vi.spyOn(document, "createElement");
    try {
      const { unmount } = render(<AttachmentMeta attachment={attachment} />);
      const video = create.mock.results.find(({ value }) => value instanceof HTMLVideoElement)?.value;
      expect(video.src).toBe(attachment.url);
      unmount();
      expect(video.hasAttribute("src")).toBe(false);
      expect(video.onloadedmetadata).toBeNull();
    } finally {
      create.mockRestore();
    }
  });
});
