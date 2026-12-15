type WebkitVideo = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
};

export function isInPicture(video?: WebkitVideo | null) {
  return Boolean(video && (document.pictureInPictureElement === video ||
    video.webkitPresentationMode === "picture-in-picture"));
}

export function canFloat(video: WebkitVideo | null) {
  return Boolean(video && !video.disablePictureInPicture &&
    ((document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") ||
     (video.webkitSetPresentationMode && video.webkitSupportsPresentationMode?.("picture-in-picture"))));
}

export async function togglePicture(video: WebkitVideo) {
  if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
  else if (document.pictureInPictureEnabled && video.requestPictureInPicture) await video.requestPictureInPicture();
  else if (video.webkitSetPresentationMode) {
    video.webkitSetPresentationMode(video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture");
  } else throw new Error("Picture-in-picture is unavailable.");
}
