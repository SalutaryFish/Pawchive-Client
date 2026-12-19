import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { save } from "@tauri-apps/plugin-dialog";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../shared/api";
import { DEFAULT_SETTINGS } from "../../../shared/lib/constants";
import {
  loadCreatorFilter,
  saveCreatorFilter,
} from "../../../shared/lib/creatorFilters";
import { useAppStore } from "../../../app/store";
import { SettingsPage } from "./Settings";
import type { SettingsBundle } from "../../../shared/types";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("../../../shared/api", () => ({
  api: {
    canTranscode: vi.fn(),
    downloadConcurrency: vi.fn(async (limit?: number) => limit ?? 2),
    autoExtractArchives: vi.fn(async (enabled?: boolean) => enabled ?? false),
    getAccountState: vi.fn(),
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
    exportSettingsBundle: vi.fn(),
    parseSettingsBundle: vi.fn(),
    restoreFavoriteCreators: vi.fn(),
    restoreLibraryBackup: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    syncAccountFavorites: vi.fn(),
    clearMediaCache: vi.fn(),
    openDownloadsFolder: vi.fn(),
    openExternal: vi.fn(),
  },
}));

function bundle(overrides: Partial<SettingsBundle> = {}): SettingsBundle {
  return {
    format: "pawchive-settings",
    version: 1,
    exportedAt: "2026-12-01T12:00:00Z",
    appVersion: "1.0.9",
    settings: DEFAULT_SETTINGS,
    creatorFilters: {},
    favorites: [],
    ...overrides,
  };
}

function wrapper(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useAppStore.setState({
      settings: DEFAULT_SETTINGS,
      toasts: [],
    });
    vi.mocked(api.canTranscode).mockResolvedValue(false);
    vi.mocked(api.getAccountState).mockResolvedValue({
      loggedIn: false,
      username: null,
    });
    vi.mocked(api.getSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
    vi.mocked(api.exportSettingsBundle).mockResolvedValue(
      "/tmp/pawchive-settings.json",
    );
    vi.mocked(api.restoreFavoriteCreators).mockResolvedValue(1);
    vi.mocked(save).mockResolvedValue("/tmp/pawchive-settings.json");
  });

  it("turns automatic zip extraction on for this device", async () => {
    wrapper(<SettingsPage />);
    const toggle = await screen.findByRole("switch", { name: /Extract zip files after download/ });
    await waitFor(() => expect(api.autoExtractArchives).toHaveBeenCalledWith());
    fireEvent.click(toggle);
    await waitFor(() => expect(api.autoExtractArchives).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("changes the download limit and persists the skip interval", async () => {
    wrapper(<SettingsPage />);
    const limit = screen.getByLabelText("Simultaneous downloads");
    await waitFor(() => expect(limit).toHaveValue("2"));
    fireEvent.change(limit, { target: { value: "4" } });
    await waitFor(() => expect(limit).toHaveValue("4"));
    expect(api.downloadConcurrency).toHaveBeenCalledWith(4);
    const skip = screen.getByLabelText("Skip interval");
    expect(skip).toHaveValue("10");
    fireEvent.change(skip, { target: { value: "30" } });
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ skipSeconds: 30 }),
    ));
  });

  it("saves the tag visibility toggles", async () => {
    wrapper(<SettingsPage />);

    fireEvent.click(await screen.findByRole("switch", { name: "Show new post tags" }));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ showNewPostTags: false }),
    ));

    fireEvent.click(
      await screen.findByRole("switch", { name: "Hide file tags" }),
    );
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ hideFileTags: true }),
      ),
    );

    fireEvent.click(screen.getByRole("switch", { name: "Hide source tags" }));
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ hideSourceTags: true }),
      ),
    );

    fireEvent.click(
      screen.getByRole("switch", { name: "Hide post play buttons" }),
    );
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ hidePostPlayButton: true }),
      ),
    );
  });

  it("saves the cloud drive info scope", async () => {
    wrapper(<SettingsPage />);

    const label = (await screen.findByText("Fetch cloud drive info")).closest(
      "label",
    );
    const select = label?.querySelector("select");
    expect(select).not.toBeNull();

    fireEvent.change(select!, { target: { value: "creatorOnly" } });

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ fetchDriveInfo: "creatorOnly" }),
      ),
    );
  });

  it("saves the filtered post display scope", async () => {
    wrapper(<SettingsPage />);

    const label = (await screen.findByText("Show filtered posts")).closest(
      "label",
    );
    const select = label?.querySelector("select");
    expect(select).not.toBeNull();

    fireEvent.change(select!, { target: { value: "creatorOnly" } });

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ showFilteredPosts: "creatorOnly" }),
      ),
    );
  });

  it("uses collapsible cards for updates and blocked creators", () => {
    wrapper(<SettingsPage />);

    const updates = screen.getByText("Updates").closest("details");
    const blocked = screen.getByText("Blocked creators").closest("details");
    expect(updates).toBeInTheDocument();
    expect(blocked).toBeInTheDocument();
    expect(updates).not.toHaveAttribute("open");
    expect(blocked).not.toHaveAttribute("open");
  });

  it("saves the comic image options", async () => {
    wrapper(<SettingsPage />);

    fireEvent.change(await screen.findByDisplayValue("All images"), {
      target: { value: "first" },
    });
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ comicFirstImageOnly: true }),
      ),
    );

    const prefetch = screen
      .getByText("Prefetch images")
      .closest("label")
      ?.querySelector("select");
    expect(prefetch).not.toBeNull();
    fireEvent.change(prefetch!, {
      target: { value: "2" },
    });
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ comicPrefetchCount: 2 }),
      ),
    );

    fireEvent.click(
      screen.getByRole("switch", { name: "Auto-enable Comic mode" }),
    );
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ comicAutoEnable: true }),
      ),
    );
  });

  it("saves the post media filter", async () => {
    wrapper(<SettingsPage />);

    fireEvent.change(
      await screen.findByDisplayValue("All posts"),
      { target: { value: "filesOnly" } },
    );

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaFilter: "filesOnly",
          hideNoMedia: false,
        }),
      ),
    );
  });

  it("saves hidden keywords when Settings closes before the debounce", async () => {
    const { unmount } = wrapper(<SettingsPage />);
    const textarea = await screen.findByPlaceholderText(
      "spoiler, commission, teaser",
    );

    fireEvent.change(textarea, { target: { value: "spoiler" } });
    unmount();

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ hiddenKeywords: ["spoiler"] }),
      ),
    );
  });

  it("exports settings with every creator filter", async () => {
    saveCreatorFilter("patreon", "1", {
      audioOnly: true,
      mediaFilter: "all",
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: ["sketch"],
    });
    wrapper(<SettingsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Export" }));

    await waitFor(() => expect(api.exportSettingsBundle).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: expect.stringContaining("pawchive-settings-"),
      }),
    );
    expect(api.exportSettingsBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({
          hiddenKeywords: DEFAULT_SETTINGS.hiddenKeywords,
        }),
        creatorFilters: {
          "patreon:1": expect.objectContaining({
            audioOnly: true,
            keywords: ["sketch"],
          }),
        },
        includeFavorites: true,
        path: "/tmp/pawchive-settings.json",
      }),
    );
  });

  it("restores settings and creator filters from a backup", async () => {
    vi.mocked(api.parseSettingsBundle).mockResolvedValue(
      bundle({
        settings: { ...DEFAULT_SETTINGS, accentColor: "#66d9ff" },
        creatorFilters: {
          "fanbox:7": {
            audioOnly: false,
            mediaFilter: "all",
            hideUnavailable: false,
            overrideGlobalKeywords: false,
            keywords: ["sketch"],
          },
        },
        favorites: [
          {
            service: "patreon",
            creatorId: "5",
            name: "Ada",
            publicId: "ada",
            addedAt: 1_700_000_000,
          },
        ],
      }),
    );
    wrapper(<SettingsPage />);

    const input = await screen.findByLabelText("Settings backup file");
    fireEvent.change(input, {
      target: {
        files: [new File(["{}"], "backup.json", { type: "application/json" })],
      },
    });

    expect(await screen.findByText("Restore settings")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ accentColor: "#66d9ff" }),
      ),
    );
    await waitFor(() =>
      expect(loadCreatorFilter("fanbox", "7").keywords).toEqual(["sketch"]),
    );
    expect(api.restoreFavoriteCreators).toHaveBeenCalledWith([
      {
        service: "patreon",
        creatorId: "5",
        name: "Ada",
        publicId: "ada",
        addedAt: 1_700_000_000,
      },
    ]);
    expect(api.parseSettingsBundle).toHaveBeenCalledWith("{}");
  });

  it("only adds the library to an export when selected", async () => {
    wrapper(<SettingsPage />);
    fireEvent.click(await screen.findByRole("switch", { name: "Include library" }));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(api.exportSettingsBundle).toHaveBeenCalledWith(
      expect.objectContaining({ librarySchedules: [] }),
    ));
  });

  it("requires opt-in for library restore and imports schedules paused", async () => {
    const library: NonNullable<SettingsBundle["library"]> = {
      playlists: [], progress: [], downloads: [], skipped: 0,
      schedules: [{
        id: "morning", creator: { service: "patreon", id: "42", name: "Ada" },
        frequency: "daily", time: "08:30", weekday: 2,
        filters: { fromDate: "", toDate: "", mediaKinds: ["audio"], order: "newest",
          skipUnavailable: false, skipExisting: false, keywords: [], maxPosts: 20 },
      }],
    };
    vi.mocked(api.parseSettingsBundle).mockResolvedValue(bundle({ library }));
    vi.mocked(api.restoreLibraryBackup).mockResolvedValue({ playlists: 0, progress: 0, downloads: 0 });
    wrapper(<SettingsPage />);
    fireEvent.change(await screen.findByLabelText("Settings backup file"), {
      target: { files: [new File(["{}"], "backup.json")] },
    });
    const toggle = await screen.findByRole("switch", { name: "Merge library" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(api.restoreLibraryBackup).toHaveBeenCalledWith(library));
    const schedules = JSON.parse(localStorage.getItem("pawchive-creator-download-schedules") ?? "[]");
    expect(schedules).toMatchObject([{ id: "morning", enabled: false, time: "08:30" }]);
  });

  it("skips favorite creators when restore favorites is off", async () => {
    vi.mocked(api.parseSettingsBundle).mockResolvedValue(
      bundle({
        favorites: [
          {
            service: "patreon",
            creatorId: "5",
            name: "Ada",
            publicId: "ada",
            addedAt: 1_700_000_000,
          },
        ],
      }),
    );
    wrapper(<SettingsPage />);

    fireEvent.change(await screen.findByLabelText("Settings backup file"), {
      target: {
        files: [new File(["{}"], "backup.json", { type: "application/json" })],
      },
    });
    fireEvent.click(
      await screen.findByRole("switch", {
        name: "Restore favorite creators (1)",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(
        useAppStore
          .getState()
          .toasts.some((toast) => toast.title === "Settings imported"),
      ).toBe(true),
    );
    expect(api.restoreFavoriteCreators).not.toHaveBeenCalled();
  });

  it("leaves creator filters alone when restore filters is off", async () => {
    saveCreatorFilter("patreon", "9", {
      audioOnly: false,
      mediaFilter: "all",
      hideUnavailable: false,
      overrideGlobalKeywords: false,
      keywords: ["keep"],
    });
    vi.mocked(api.parseSettingsBundle).mockResolvedValue(
      bundle({
        settings: { ...DEFAULT_SETTINGS, mediaFilter: "filesOnly" },
        creatorFilters: {
          "fanbox:7": {
            audioOnly: false,
            mediaFilter: "all",
            hideUnavailable: false,
            overrideGlobalKeywords: false,
            keywords: ["sketch"],
          },
        },
      }),
    );
    wrapper(<SettingsPage />);

    fireEvent.change(await screen.findByLabelText("Settings backup file"), {
      target: {
        files: [new File(["{}"], "backup.json", { type: "application/json" })],
      },
    });
    fireEvent.click(
      await screen.findByRole("switch", {
        name: "Restore creator filters (1)",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ mediaFilter: "filesOnly" }),
      ),
    );
    expect(loadCreatorFilter("patreon", "9")).toMatchObject({
      mediaFilter: "all",
      keywords: ["keep"],
    });
    expect(loadCreatorFilter("fanbox", "7").keywords).toEqual([]);
  });

  it.each([
    [true, true], [true, false], [false, false], [undefined, false],
  ] as const)("handles empty lists with inclusion %s and opt-in %s", async (included, clear) => {
    saveCreatorFilter("patreon", "9", {
      audioOnly: false, mediaFilter: "all", hideUnavailable: false,
      overrideGlobalKeywords: false, keywords: ["keep"],
    });
    vi.mocked(api.parseSettingsBundle).mockResolvedValue(bundle({
      favoritesIncluded: included, creatorFiltersIncluded: included,
    }));
    wrapper(<SettingsPage />);
    fireEvent.change(await screen.findByLabelText("Settings backup file"), {
      target: { files: [new File(["{}"], "backup.json")] },
    });
    await screen.findByText("Restore settings");
    for (const name of ["Clear local favorite creators", "Clear local creator filters"]) {
      const toggle = screen.queryByRole("switch", { name });
      if (included) {
        expect(toggle).toHaveAttribute("aria-checked", "false");
        if (clear) fireEvent.click(toggle!);
      } else {
        expect(toggle).toBeNull();
      }
    }
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(screen.queryByText("Restore settings")).toBeNull());
    expect(loadCreatorFilter("patreon", "9").keywords).toEqual(clear ? [] : ["keep"]);
    if (clear) expect(api.restoreFavoriteCreators).toHaveBeenCalledWith([]);
    else expect(api.restoreFavoriteCreators).not.toHaveBeenCalled();
  });
});
