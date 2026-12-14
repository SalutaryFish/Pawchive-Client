import { describe, expect, it } from "vitest";
import {
  isMegaFileUrl,
  needsMediaResolution,
  playbackProgressKey,
  providerForUrl,
} from "./queue";

describe("playback progress key", () => {
  it("uses the archive-relative path for post, playlist and download entries", () => {
    const url = "https://file.pawchive.pw/data/aa/bb/clip.mp4";
    expect(playbackProgressKey({ url, filePath: "aa/bb/clip.mp4" })).toBe(
      "aa/bb/clip.mp4",
    );
    expect(playbackProgressKey({ url, filePath: "/aa/bb/clip.mp4" })).toBe(
      "aa/bb/clip.mp4",
    );
    expect(
      playbackProgressKey({
        url,
        filePath: "/var/mobile/Containers/Data/Application/Downloads/clip.mp4",
      }),
    ).toBe("aa/bb/clip.mp4");
  });

  it.each(["/storage/emulated/0", "/sdcard", "/data/user/0", "/data/data"])(
    "uses the archive key for Android downloads under %s",
    (root) => {
      const url = "https://file.pawchive.pw/data/aa/bb/clip.mp4";
      expect(playbackProgressKey({ url, filePath: root + "/Movies/clip.mp4" }))
        .toBe("aa/bb/clip.mp4");
    },
  );

  it("falls back to a normalized local path", () => {
    expect(
      playbackProgressKey({
        url: "not-a-url",
        filePath: "C:\\Users\\Ada\\Downloads\\clip.mp4",
      }),
    ).toBe("C:/Users/Ada/Downloads/clip.mp4");
  });

  it("keeps password-protected MEGA links separate", () => {
    const first = playbackProgressKey({
      url: "https://mega.nz/#P!first",
      filePath: "https://mega.nz/#P!first",
    });
    const second = playbackProgressKey({
      url: "https://mega.nz/#P!second",
      filePath: "https://mega.nz/#P!second",
    });
    expect(first).not.toBe(second);
    expect(first).toContain("#P!first");
  });

  it("keeps Proton files from the same share separate", () => {
    const first = playbackProgressKey({
      url: "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass",
      filePath: "https://drive.proton.me/urls/token?pawchive_node=vol~one#pass",
    });
    const second = playbackProgressKey({
      url: "https://drive.proton.me/urls/token?pawchive_node=vol~two#pass",
      filePath: "https://drive.proton.me/urls/token?pawchive_node=vol~two#pass",
    });
    expect(first).not.toBe(second);
    expect(first).toContain("pawchive_node=vol~one");
  });

  it("keeps Nextcloud files from the same share separate", () => {
    const first = playbackProgressKey({
      url: "https://cloud.example.com/s/abcdef123456?path=%2Fone.mp4",
      filePath: "https://cloud.example.com/s/abcdef123456?path=%2Fone.mp4",
    });
    const second = playbackProgressKey({
      url: "https://cloud.example.com/s/abcdef123456?path=%2Ftwo.mp4",
      filePath: "https://cloud.example.com/s/abcdef123456?path=%2Ftwo.mp4",
    });
    expect(first).not.toBe(second);
    expect(first).toContain("path=%2Fone.mp4");
  });
});

describe("MEGA links", () => {
  it("recognises current and legacy file links", () => {
    expect(
      isMegaFileUrl(
        "https://mega.nz/file/cH51DYDR#qH7QOfRcM-7N9riZWdSjsRq5VDTLfIhThx1capgVA30",
      ),
    ).toBe(true);
    expect(
      isMegaFileUrl(
        "https://mega.nz/#!Ue5VRSIQ!kC2E4a4JwfWWCWYNJovGFHlbz8FN-ISsBAGPzvTjT6k",
      ),
    ).toBe(true);
    expect(
      isMegaFileUrl(
        "https://mega.nz/folder/RBA1wbzZ#9JumpYIWHYvgZ0RyL6wIBQ/file/UQZkxRhB",
      ),
    ).toBe(true);
    expect(
      isMegaFileUrl(
        "https://mega.nz/#F!RBA1wbzZ!9JumpYIWHYvgZ0RyL6wIBQ!UQZkxRhB",
      ),
    ).toBe(true);
  });

  it("ignores folders and ordinary media", () => {
    expect(isMegaFileUrl("https://mega.nz/folder/abc#def")).toBe(false);
    expect(isMegaFileUrl("https://cdn.example.com/clip.mp4")).toBe(false);
  });
});

describe("provider resolution", () => {
  it("asks the backend for provider share links", () => {
    expect(
      needsMediaResolution(
        "https://mega.nz/file/cH51DYDR#qH7QOfRcM-7N9riZWdSjsRq5VDTLfIhThx1capgVA30",
      ),
    ).toBe(true);
    expect(
      needsMediaResolution(
        "https://drive.google.com/file/d/13Ln54rOyA7C98ACx-k6KASb4OVYSF9iv/view",
      ),
    ).toBe(true);
    expect(
      needsMediaResolution("https://www.dropbox.com/scl/fi/abc/clip.mp4?dl=0"),
    ).toBe(true);
    expect(needsMediaResolution("https://gofile.io/d/41qLzaRk")).toBe(true);
    expect(
      needsMediaResolution("https://drive.proton.me/urls/abc#password"),
    ).toBe(true);
    expect(
      needsMediaResolution("https://cloud.example.com/s/abcdef123456"),
    ).toBe(true);
    expect(
      needsMediaResolution(
        "https://cloud.example.com/public.php?service=files&t=abcdef123456",
      ),
    ).toBe(true);
  });

  it("classifies Proton share and child links", () => {
    expect(providerForUrl("https://drive.proton.me/urls/abc#password")).toBe(
      "proton",
    );
    expect(
      providerForUrl(
        "https://drive.proton.me/urls/abc?pawchive_node=vol~link#password",
      ),
    ).toBe("proton");
    expect(providerForUrl("https://proton.me/urls/abc#password")).toBe(
      "external",
    );
  });

  it("leaves direct archive and third-party media alone", () => {
    expect(
      needsMediaResolution("https://file.pawchive.pw/data/aa/clip.mp4"),
    ).toBe(false);
    expect(needsMediaResolution("https://cdn.example.com/clip.mp4")).toBe(false);
  });

  it("classifies Nextcloud share and child links", () => {
    expect(providerForUrl("https://cloud.example.com/s/abcdef123456")).toBe(
      "nextcloud",
    );
    expect(
      providerForUrl(
        "https://cloud.example.com/nextcloud/index.php/s/abcdef123456/download?path=%2Fclip.mp4",
      ),
    ).toBe("nextcloud");
    expect(
      providerForUrl(
        "https://cloud.example.com/public.php?service=files&t=abcdef123456",
      ),
    ).toBe("nextcloud");
    expect(
      providerForUrl("https://cloud.example.com/photos/abcdef123456"),
    ).toBe("external");
    expect(providerForUrl("https://www.dropbox.com/s/abcdef123456")).toBe(
      "dropbox",
    );
  });
});
