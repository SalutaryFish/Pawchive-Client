import { expect, it, vi } from "vitest";
import { canFloat, togglePicture } from "./picture";

it("supports WebKit picture-in-picture and returning inline", async () => {
  const video = Object.assign(document.createElement("video"), {
    webkitSupportsPresentationMode: () => true,
    webkitSetPresentationMode: vi.fn(),
    webkitPresentationMode: "inline",
  });
  expect(canFloat(video)).toBe(true);
  await togglePicture(video);
  expect(video.webkitSetPresentationMode).toHaveBeenCalledWith("picture-in-picture");
  video.webkitPresentationMode = "picture-in-picture";
  await togglePicture(video);
  expect(video.webkitSetPresentationMode).toHaveBeenLastCalledWith("inline");
});
