import { beforeEach, describe, expect, it } from "vitest";
import type { CreatorFilter, PostSummary } from "../types";
import {
  creatorFilterActive,
  autoComicModeForCreator,
  detectAsmrCreator,
  exportCreatorFilters,
  firstImageOnlyForCreator,
  importCreatorFilters,
  loadCreatorFilter,
  parseFilterKeywords,
  postMatchesCreatorFilter,
  resolveCreatorFilter,
  saveCreatorFilter,
} from "./creatorFilters";

function post(overrides: Partial<PostSummary> = {}): PostSummary {
  return {
    id: "1",
    service: "patreon",
    user: "1",
    creatorName: "Artist",
    title: "A post",
    excerpt: "",
    published: 0,
    added: 0,
    thumbnailUrl: null,
    attachmentCount: 0,
    mediaKinds: ["image"],
    previewState: null,
    hasFull: true,
    imported: true,
    exceedsLimit: false,
    unavailable: false,
    ...overrides,
  };
}

describe("creator filters", () => {
  it("matches audio-only and keyword rules", () => {
    const filter = {
      audioOnly: true,
      mediaFilter: "all" as const,
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: ["sketch"],
    };
    expect(postMatchesCreatorFilter(post(), filter)).toBe(false);
    expect(
      postMatchesCreatorFilter(
        post({ mediaKinds: [], mediaPending: true }),
        filter,
      ),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ mediaKinds: ["video"], mediaPending: true }), filter),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ mediaKinds: ["audio"] }), filter),
    ).toBe(true);
    expect(
      postMatchesCreatorFilter(
        post({ mediaKinds: ["audio"], mediaPending: true }),
        filter,
      ),
    ).toBe(true);
    expect(
      postMatchesCreatorFilter(
        post({ mediaKinds: ["audio"], title: "Rough sketch" }),
        filter,
      ),
    ).toBe(false);
    expect(creatorFilterActive(filter)).toBe(true);
    expect(
      creatorFilterActive({
        audioOnly: false,
        mediaFilter: "all" as const,
        hideUnavailable: false,
        overrideGlobalKeywords: false,
        keywords: [],
      }),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ attachmentCount: 0, mediaKinds: [] }), {
        audioOnly: false,
        mediaFilter: "filesAndPictures" as const,
        hideUnavailable: false,
        overrideGlobalKeywords: false,
        keywords: [],
      }),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(
        post({
          attachmentCount: 0,
          mediaKinds: [],
          excerpt: "https://example.com",
        }),
        {
          audioOnly: false,
          mediaFilter: "filesAndPictures" as const,
          hideUnavailable: false,
          overrideGlobalKeywords: false,
          keywords: [],
        },
      ),
    ).toBe(false);
  });

  it("detects ASMR creators from names and post text", () => {
    expect(detectAsmrCreator("ASMR Haven", "", [])).toBe(true);
    expect(
      detectAsmrCreator("Quiet Artist", "", [
        post({ title: "ASMR whisper practice" }),
      ]),
    ).toBe(true);
    expect(detectAsmrCreator("Ai", "", [])).toBe(false);
  });

  it("hides unavailable posts when the creator filter asks for it", () => {
    const filter = {
      audioOnly: false,
      mediaFilter: "all" as const,
      hideUnavailable: true,
      overrideGlobalKeywords: false,
      keywords: [],
    };
    expect(
      postMatchesCreatorFilter(post({ unavailable: true }), filter),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ unavailable: false }), filter),
    ).toBe(true);
  });

  it("allows a creator to override global keywords", () => {
    const filter = {
      audioOnly: false,
      mediaFilter: "all" as const,
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
    };
    const spoiler = post({ title: "A spoiler post" });
    expect(postMatchesCreatorFilter(spoiler, filter, ["spoiler"])).toBe(false);
    expect(
      postMatchesCreatorFilter(
        spoiler,
        { ...filter, overrideGlobalKeywords: true },
        ["spoiler"],
      ),
    ).toBe(true);
  });

  it("deduplicates and trims keywords", () => {
    expect(parseFilterKeywords(" sketch, Sketch\ncommission, ")).toEqual([
      "sketch",
      "commission",
    ]);
  });
});

describe("creator filter inheritance", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("leaves Post media and Hide unavailable on the main settings", () => {
    const filter = loadCreatorFilter("patreon", "1");
    expect(filter.mediaFilterOverride).toBeUndefined();
    expect(filter.hideUnavailableOverride).toBeUndefined();
  });

  it("persists explicit media and unavailable overrides", () => {
    saveCreatorFilter("patreon", "1", {
      audioOnly: false,
      mediaFilter: "filesOnly",
      hideUnavailable: true,
      mediaFilterOverride: true,
      hideUnavailableOverride: true,
      overrideGlobalKeywords: false,
      keywords: [],
    });

    const filter = loadCreatorFilter("patreon", "1");
    expect(filter.mediaFilter).toBe("filesOnly");
    expect(filter.mediaFilterOverride).toBe(true);
    expect(filter.hideUnavailable).toBe(true);
    expect(filter.hideUnavailableOverride).toBe(true);
    expect(creatorFilterActive(filter)).toBe(true);
  });

  it("does not treat legacy values as overrides", () => {
    saveCreatorFilter("patreon", "1", {
      audioOnly: false,
      mediaFilter: "filesOnly",
      hideUnavailable: true,
      overrideGlobalKeywords: false,
      keywords: [],
    });

    const filter = loadCreatorFilter("patreon", "1");
    expect(filter.mediaFilterOverride).toBeUndefined();
    expect(filter.hideUnavailableOverride).toBeUndefined();
  });

  it("persists a comic first-image override", () => {
    const base = {
      audioOnly: false,
      mediaFilter: "all" as const,
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
    };
    window.localStorage.removeItem("pawchive-creator-filter:patreon:comic");

    expect(firstImageOnlyForCreator("patreon", "comic", true)).toBe(true);
    expect(firstImageOnlyForCreator("patreon", "comic", false)).toBe(false);

    saveCreatorFilter("patreon", "comic", { ...base, firstImageOnly: false });
    expect(loadCreatorFilter("patreon", "comic").firstImageOnly).toBe(false);
    expect(creatorFilterActive({ ...base, firstImageOnly: false })).toBe(true);
    expect(firstImageOnlyForCreator("patreon", "comic", true)).toBe(false);

    saveCreatorFilter("patreon", "comic", { ...base, firstImageOnly: true });
    expect(firstImageOnlyForCreator("patreon", "comic", false)).toBe(true);
  });

  it("persists an auto-comic override", () => {
    const base = {
      audioOnly: false,
      mediaFilter: "all" as const,
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
    };
    window.localStorage.removeItem("pawchive-creator-filter:patreon:autoComic");

    expect(autoComicModeForCreator("patreon", "autoComic", true)).toBe(true);
    expect(autoComicModeForCreator("patreon", "autoComic", false)).toBe(false);

    saveCreatorFilter("patreon", "autoComic", {
      ...base,
      autoComicMode: false,
    });
    expect(loadCreatorFilter("patreon", "autoComic").autoComicMode).toBe(false);
    expect(creatorFilterActive({ ...base, autoComicMode: false })).toBe(true);
    expect(autoComicModeForCreator("patreon", "autoComic", true)).toBe(false);

    saveCreatorFilter("patreon", "autoComic", {
      ...base,
      autoComicMode: true,
    });
    expect(autoComicModeForCreator("patreon", "autoComic", false)).toBe(true);
  });

  it("persists a per-creator cloud drive override", () => {
    window.localStorage.removeItem("pawchive-creator-filter:patreon:cloud");

    saveCreatorFilter(
      "patreon",
      "cloud",
      creatorFilter({ fetchDriveInfo: false }),
    );
    expect(loadCreatorFilter("patreon", "cloud").fetchDriveInfo).toBe(false);
    expect(creatorFilterActive(creatorFilter({ fetchDriveInfo: false }))).toBe(
      true,
    );

    saveCreatorFilter(
      "patreon",
      "cloud",
      creatorFilter({ fetchDriveInfo: true }),
    );
    expect(loadCreatorFilter("patreon", "cloud").fetchDriveInfo).toBe(true);
  });

  it("persists a show-filtered-posts override", () => {
    window.localStorage.removeItem("pawchive-creator-filter:patreon:gray");

    saveCreatorFilter(
      "patreon",
      "gray",
      creatorFilter({ showFilteredPosts: false }),
    );

    expect(loadCreatorFilter("patreon", "gray").showFilteredPosts).toBe(false);
    expect(
      creatorFilterActive(creatorFilter({ showFilteredPosts: false })),
    ).toBe(true);
  });

  it("matches files-and-pictures and files-only modes", () => {
    const filesAndPictures = {
      audioOnly: false,
      mediaFilter: "filesAndPictures" as const,
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: [],
    };
    const filesOnly = { ...filesAndPictures, mediaFilter: "filesOnly" as const };
    expect(
      postMatchesCreatorFilter(post({ attachmentCount: 0, mediaKinds: [] }), filesAndPictures),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ attachmentCount: 1, mediaKinds: ["image"] }), filesAndPictures),
    ).toBe(true);
    expect(
      postMatchesCreatorFilter(post({ attachmentCount: 1, mediaKinds: ["image"] }), filesOnly),
    ).toBe(false);
    expect(
      postMatchesCreatorFilter(post({ attachmentCount: 1, mediaKinds: ["video"] }), filesOnly),
    ).toBe(true);
  });
});

const mainSettings = {
  mediaFilter: "filesAndPictures" as const,
  hideNoMedia: false,
  hideUnavailablePosts: true,
  showFilteredPosts: "creatorOnly" as const,
  fetchDriveInfo: "general" as const,
  hiddenKeywords: ["spoiler"],
};

describe("resolved creator filter", () => {
  it("follows the main settings when there is no override", () => {
    const resolved = resolveCreatorFilter({
      filter: creatorFilter(),
      settings: mainSettings,
      autoAudioOnly: true,
    });

    expect(resolved.mediaFilter).toBe("filesAndPictures");
    expect(resolved.hideUnavailable).toBe(true);
    expect(resolved.showFilteredPosts).toBe(true);
    expect(resolved.fetchDriveInfo).toBe(true);
    expect(resolved.globalKeywords).toEqual(["spoiler"]);
    expect(resolved.audioOnly).toBe(true);
    expect(resolved.resolveDriveInfo).toBe(true);
  });

  it("uses explicit overrides and drops global keywords when replaced", () => {
    const resolved = resolveCreatorFilter({
      filter: creatorFilter({
        mediaFilter: "filesOnly",
        mediaFilterOverride: true,
        hideUnavailable: false,
        hideUnavailableOverride: true,
        showFilteredPosts: false,
        fetchDriveInfo: false,
        overrideGlobalKeywords: true,
        keywords: ["sketch"],
      }),
      settings: mainSettings,
    });

    expect(resolved.mediaFilter).toBe("filesOnly");
    expect(resolved.hideUnavailable).toBe(false);
    expect(resolved.showFilteredPosts).toBe(false);
    expect(resolved.fetchDriveInfo).toBe(false);
    expect(resolved.globalKeywords).toEqual([]);
    expect(resolved.resolveDriveInfo).toBe(false);
  });
});

function creatorFilter(overrides: Partial<CreatorFilter> = {}): CreatorFilter {
  return {
    audioOnly: false,
    mediaFilter: "all",
    hideUnavailable: false,
    overrideGlobalKeywords: false,
    keywords: [],
    ...overrides,
  };
}

describe("creator filter backups", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("exports every saved filter and skips malformed entries", () => {
    saveCreatorFilter(
      "patreon",
      "1",
      creatorFilter({ keywords: ["sketch"] }),
    );
    saveCreatorFilter("fanbox", "2", creatorFilter({ audioOnly: true }));
    window.localStorage.setItem("pawchive-creator-filter:broken", "{");
    window.localStorage.setItem("unrelated", "{}");

    const filters = exportCreatorFilters();

    expect(Object.keys(filters).sort()).toEqual(["fanbox:2", "patreon:1"]);
    expect(filters["patreon:1"].keywords).toEqual(["sketch"]);
    expect(filters["fanbox:2"].audioOnly).toBe(true);
  });

  it("replaces stored filters and keeps false overrides", () => {
    saveCreatorFilter("patreon", "old", creatorFilter({ audioOnly: true }));

    const count = importCreatorFilters({
      "patreon:1": creatorFilter({
        audioOnly: true,
        firstImageOnly: false,
        autoComicMode: false,
      }),
      "bad-key": creatorFilter(),
    });

    expect(count).toBe(1);
    expect(loadCreatorFilter("patreon", "1")).toMatchObject({
      audioOnly: true,
      firstImageOnly: false,
      autoComicMode: false,
    });
    expect(
      window.localStorage.getItem("pawchive-creator-filter:patreon:old"),
    ).toBeNull();
  });

  it("round-trips an export into an empty profile", () => {
    saveCreatorFilter(
      "patreon",
      "1",
      creatorFilter({ audioOnly: true, keywords: ["sketch"] }),
    );
    saveCreatorFilter(
      "fanbox",
      "2",
      creatorFilter({ hideUnavailable: true, asmr: true }),
    );
    const exported = exportCreatorFilters();

    window.localStorage.clear();
    expect(importCreatorFilters(exported)).toBe(2);

    expect(loadCreatorFilter("patreon", "1")).toMatchObject({
      audioOnly: true,
      keywords: ["sketch"],
    });
    expect(loadCreatorFilter("fanbox", "2")).toMatchObject({
      hideUnavailable: true,
      asmr: true,
    });
  });

  it("rolls back stored filters when a write fails", () => {
    saveCreatorFilter("patreon", "1", creatorFilter({ audioOnly: true }));
    const originalStorage = window.localStorage;
    const failingStorage = {
      get length() {
        return originalStorage.length;
      },
      clear() {
        originalStorage.clear();
      },
      getItem(key: string) {
        return originalStorage.getItem(key);
      },
      key(index: number) {
        return originalStorage.key(index);
      },
      removeItem(key: string) {
        originalStorage.removeItem(key);
      },
      setItem(key: string, value: string) {
        if (key === "pawchive-creator-filter:fanbox:3") {
          throw new Error("quota exceeded");
        }
        originalStorage.setItem(key, value);
      },
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: failingStorage,
    });

    try {
      expect(() =>
        importCreatorFilters({
          "fanbox:2": creatorFilter({ audioOnly: true }),
          "fanbox:3": creatorFilter({ audioOnly: true }),
        }),
      ).toThrow("quota exceeded");
    } finally {
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: originalStorage,
      });
    }

    expect(loadCreatorFilter("patreon", "1").audioOnly).toBe(true);
    expect(loadCreatorFilter("fanbox", "2").audioOnly).toBe(false);
    expect(loadCreatorFilter("fanbox", "3").audioOnly).toBe(false);
  });

  it("counts a disabled ASMR override as an active filter", () => {
    expect(creatorFilterActive(creatorFilter({ asmr: false }))).toBe(true);
  });
});
