import { render } from "@testing-library/react";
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
