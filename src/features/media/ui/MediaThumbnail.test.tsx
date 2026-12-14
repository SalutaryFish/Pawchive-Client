import { api } from "../../../shared/api";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaThumbnail } from "./MediaThumbnail";

describe("media thumbnail", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows an image that is already cached", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      true,
    );

    const { container } = render(
      <MediaThumbnail
        kind="image"
        thumbnailUrl="https://img.pawchive.pw/thumbnail/data/aa/bb/image.jpg"
        mediaUrl="https://file.pawchive.pw/data/aa/bb/image.jpg"
      />,
    );

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image).toHaveClass("opacity-100");
  });

  it("falls back to the thumbnail if refreshing a missing local image fails", async () => {
    vi.spyOn(api, "localMediaUrl").mockResolvedValueOnce("local.jpg")
      .mockRejectedValueOnce(new Error("missing"));
    const { container } = render(
      <MediaThumbnail kind="image" localPath="/tmp/a.jpg" thumbnailUrl="preview.jpg" />,
    );
    const image = container.querySelector("img")!;
    await waitFor(() => expect(image).toHaveAttribute("src", "local.jpg"));
    fireEvent.error(image);
    await waitFor(() => expect(image).toHaveAttribute("src", "preview.jpg"));
  });
});
