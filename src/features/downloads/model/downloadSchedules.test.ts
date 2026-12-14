import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import type { PostPage, PostSummary } from "../../../shared/types";
import {
  createCreatorDownloadSchedule,
  computeNextRun,
  deleteSchedule,
  describeSchedule,
  DOWNLOAD_SCHEDULES_KEY,
  loadSchedules,
  markScheduleRun,
  runCreatorDownloadSchedule,
  updateSchedule,
  updateScheduleSettings,
  useDownloadScheduler,
  nextWake,
  setWakeEnabled,
  saveSchedules,
} from "./downloadSchedules";
import type { CreatorDownloadFilters } from "./creatorDownload";

const filters: CreatorDownloadFilters = {
  fromDate: "2026-01-01",
  toDate: "2026-01-31",
  maxPosts: 50,
  keywords: ["spoiler"],
  mediaKinds: ["image", "video"],
  skipUnavailable: false,
  skipExisting: true,
  order: "newest",
};

function post(id: string): PostSummary {
  return {
    id,
    service: "patreon",
    user: "42",
    creatorName: "Ada",
    title: `Post ${id}`,
    excerpt: "",
    published: 1_700_000_000,
    added: 1_700_000_000,
    thumbnailUrl: null,
    attachmentCount: 1,
    mediaKinds: ["image"],
    previewState: null,
    hasFull: null,
    imported: true,
    exceedsLimit: false,
    unavailable: false,
  } as PostSummary;
}

describe("creator download schedules", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAppStore.setState({ toasts: [] });
    vi.restoreAllMocks();
  });

  it("only arms the earliest enabled timer by explicit desktop opt-in", async () => {
    const arm = vi.spyOn(api, "armDownloadWake").mockResolvedValue(undefined);
    const row = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      frequency: "daily", time: "08:00", weekday: 1, filters,
    });
    expect(nextWake([{ ...row, enabled: false }])).toBeNull();
    expect(nextWake([row, { ...row, scanRetryAt: 12500 }])).toBe(13);
    saveSchedules([row]);
    expect(arm).not.toHaveBeenCalled();
    setWakeEnabled(true);
    await vi.waitFor(() => expect(arm).toHaveBeenCalledWith(Math.ceil(row.nextRunAt / 1000)));
    setWakeEnabled(false);
    await vi.waitFor(() => expect(arm).toHaveBeenLastCalledWith(null));
  });

  it("computes daily and weekly next runs in local time", () => {
    const now = new Date(2026, 0, 15, 8, 0, 0).getTime();
    expect(computeNextRun(now, "daily", "09:00", 1)).toBe(
      new Date(2026, 0, 15, 9, 0, 0).getTime(),
    );
    expect(computeNextRun(now, "daily", "07:00", 1)).toBe(
      new Date(2026, 0, 16, 7, 0, 0).getTime(),
    );

    const weekly = computeNextRun(now, "weekly", "09:00", 5);
    expect(weekly).toBe(new Date(2026, 0, 16, 9, 0, 0).getTime());
    expect(new Date(weekly).getDay()).toBe(5);
  });

  it("keeps the requested clock time on the day after a spring gap", () => {
    // Run with TZ=America/New_York to exercise the missing 02:30 on March 8.
    const now = new Date(2026, 2, 8, 12).getTime();
    const monday = new Date(2026, 2, 9, 2, 30).getTime();
    expect(computeNextRun(now, "daily", "02:30", 1)).toBe(monday);
    expect(computeNextRun(now, "weekly", "02:30", 1)).toBe(monday);
  });

  it("advances a Sunday at the exact run time across the year boundary", () => {
    const now = new Date(2026, 11, 27, 9).getTime();
    expect(computeNextRun(now, "weekly", "09:00", 0)).toBe(
      new Date(2027, 0, 3, 9).getTime(),
    );
  });

  it("isolates a malformed schedule time from valid rows", () => {
    const good = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    const bad = { ...good, id: "bad", time: 123, nextRunAt: undefined };
    window.localStorage.setItem(DOWNLOAD_SCHEDULES_KEY, JSON.stringify([bad, good]));
    expect(loadSchedules()).toContainEqual(good);
  });

  it("keeps a completed run in memory when the storage write fails", () => {
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    const store = window.localStorage;
    const target = Object.prototype.hasOwnProperty.call(store, "setItem") ? store : Storage.prototype;
    const write = vi.spyOn(target, "setItem").mockImplementation(() => {
      throw new Error("storage full");
    });
    try {
      markScheduleRun(schedule.id, schedule.nextRunAt);
      expect(loadSchedules()[0].nextRunAt).toBeGreaterThan(schedule.nextRunAt);
      expect(useAppStore.getState().toasts[0]?.kind).toBe("error");
    } finally {
      write.mockRestore();
      deleteSchedule(schedule.id);
    }
    expect(loadSchedules()).toEqual([]);
  });

  it("stores, updates and deletes schedules", () => {
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters,
      frequency: "weekly",
      time: "18:30",
      weekday: 5,
    });

    const stored = loadSchedules();
    expect(stored).toHaveLength(1);
    expect(stored[0].creator).toMatchObject({ id: "42", name: "Ada" });
    expect(stored[0].filters.fromDate).toBe("");
    expect(stored[0].filters.toDate).toBe("");
    expect(stored[0].filters.skipExisting).toBe(true);
    expect(describeSchedule(schedule)).toContain("Friday at 18:30");

    updateSchedule(schedule.id, { enabled: false });
    expect(loadSchedules()[0].enabled).toBe(false);

    markScheduleRun(schedule.id, Date.now());
    expect(loadSchedules()[0].lastRunAt).not.toBeNull();

    deleteSchedule(schedule.id);
    expect(loadSchedules()).toHaveLength(0);
    expect(window.localStorage.getItem(DOWNLOAD_SCHEDULES_KEY)).toBe("[]");
  });

  it("updates schedule behavior and recalculates the next run", () => {
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters,
      frequency: "daily",
      time: "09:00",
      weekday: 1,
    });

    updateScheduleSettings(schedule.id, {
      frequency: "weekly",
      time: "18:30",
      weekday: 5,
      filters: {
        ...filters,
        maxPosts: 12,
        keywords: ["teaser"],
        mediaKinds: ["video"],
        skipUnavailable: true,
        skipExisting: false,
      },
    });

    const updated = loadSchedules()[0];
    expect(updated.frequency).toBe("weekly");
    expect(updated.time).toBe("18:30");
    expect(updated.weekday).toBe(5);
    expect(updated.filters.maxPosts).toBe(12);
    expect(updated.filters.keywords).toEqual(["teaser"]);
    expect(updated.filters.mediaKinds).toEqual(["video"]);
    expect(updated.filters.skipUnavailable).toBe(true);
    expect(updated.filters.skipExisting).toBe(false);
    expect(updated.filters.fromDate).toBe("");
    expect(new Date(updated.nextRunAt).getDay()).toBe(5);
    expect(describeSchedule(updated)).toContain("Friday at 18:30");
  });

  it("runs a schedule with the saved media filters and skips existing files", async () => {
    const page: PostPage = {
      items: [post("1")],
      offset: 0,
      hasMore: false,
    };
    vi.spyOn(api, "getCreatorDownloadPosts").mockResolvedValue(page);
    vi.spyOn(api, "downloadCreatorPosts").mockResolvedValue({
      posts: 1,
      queued: 1,
      skipped: 0,
      locked: 0,
      failed: 0,
      folder: "Ada",
    });

    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters,
      frequency: "daily",
      time: "09:00",
      weekday: 1,
    });

    const result = await runCreatorDownloadSchedule(schedule);

    expect(result?.queued).toBe(1);
    expect(api.downloadCreatorPosts).toHaveBeenCalledWith({
      service: "patreon",
      creatorId: "42",
      postIds: ["1"],
      mediaKinds: ["image", "video"],
      skipExisting: true,
    });
    expect(loadSchedules()[0].lastRunAt).not.toBeNull();
    expect(useAppStore.getState().toasts[0]?.title).toBe(
      "Scheduled download",
    );
  });

  it("honors a schedule that turns skip existing off", async () => {
    vi.spyOn(api, "getCreatorDownloadPosts").mockResolvedValue({
      items: [post("1")],
      offset: 0,
      hasMore: false,
    });
    vi.spyOn(api, "downloadCreatorPosts").mockResolvedValue({
      posts: 1,
      queued: 1,
      skipped: 0,
      locked: 0,
      failed: 0,
      folder: "Ada",
    });

    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters: { ...filters, skipExisting: false },
      frequency: "daily",
      time: "09:00",
      weekday: 1,
    });

    await runCreatorDownloadSchedule(schedule);

    expect(api.downloadCreatorPosts).toHaveBeenCalledWith(
      expect.objectContaining({ skipExisting: false }),
    );
  });

  it("realigns future clock times after travel and keeps overdue catch-up", () => {
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    const shifted = { ...schedule, nextRunAt: schedule.nextRunAt + 3600000 };
    const due = { ...schedule, id: "due", nextRunAt: Date.now() - 60000 };
    localStorage.setItem(DOWNLOAD_SCHEDULES_KEY, JSON.stringify([shifted, due]));
    expect(loadSchedules().map((row) => row.nextRunAt)).toEqual([
      schedule.nextRunAt, due.nextRunAt,
    ]);
  });

  it("does not fire early when the old time passes after travelling west", () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(new Date(2026, 5, 10, 6).getTime());
      const schedule = createCreatorDownloadSchedule({
        creator: { service: "patreon", id: "42", name: "Ada" },
        filters, frequency: "daily", time: "09:00", weekday: 1,
      });
      const oldTime = schedule.nextRunAt - 3600000;
      localStorage.setItem(DOWNLOAD_SCHEDULES_KEY, JSON.stringify([
        { ...schedule, nextRunAt: oldTime },
      ]));
      expect(loadSchedules()[0].nextRunAt).toBe(schedule.nextRunAt);
      clock.mockReturnValue(oldTime);
      expect(loadSchedules()[0].nextRunAt).toBe(schedule.nextRunAt);
    } finally {
      clock.mockRestore();
    }
  });

  it("explains manual recovery when a scheduled scan fails", async () => {
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    vi.spyOn(api, "getCreatorDownloadPosts").mockRejectedValue(new Error("Offline"));
    const queue = vi.spyOn(api, "downloadCreatorPosts");
    await runCreatorDownloadSchedule(schedule);
    expect(queue).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts[0].message).toContain("Run now");
    expect(loadSchedules()[0].nextRunAt).toBeGreaterThan(Date.now());
  });

  it("catches up immediately when the app returns, with one scan per due schedule", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 5, 1, 8).getTime());
    const row = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    const scan = vi.spyOn(api, "getCreatorDownloadPosts").mockResolvedValue({
      items: [], offset: 0, hasMore: false,
    });
    const ready = useAppStore.getState().ready;
    useAppStore.setState({ ready: true });
    const hook = renderHook(useDownloadScheduler);
    try {
      clock.mockReturnValue(row.nextRunAt + 1000);
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(scan).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(loadSchedules()[0].nextRunAt).toBeGreaterThan(Date.now()));
      hook.unmount();
      clock.mockReturnValue(loadSchedules()[0].nextRunAt);
      window.dispatchEvent(new Event("focus"));
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      hook.unmount();
      useAppStore.setState({ ready });
      clock.mockRestore();
    }
  });

  it("retries a transient scheduled scan once, even after reloading the list", async () => {
    vi.useFakeTimers();
    const ready = useAppStore.getState().ready;
    useAppStore.setState({ ready: true });
    vi.setSystemTime(new Date(2026, 2, 7, 8, 59));
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters, frequency: "daily", time: "09:00", weekday: 1,
    });
    const scan = vi.spyOn(api, "getCreatorDownloadPosts").mockRejectedValue({
      code: "network", message: "offline", retryable: true,
    });
    const queue = vi.spyOn(api, "downloadCreatorPosts");
    const hook = renderHook(useDownloadScheduler);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(loadSchedules()[0].scanRetryAt).toBe(schedule.nextRunAt + 15 * 60_000);
      const regular = new Date(2026, 2, 8, 9).getTime();
      expect(loadSchedules()[0].nextRunAt).toBe(regular);
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(scan).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(scan).toHaveBeenCalledTimes(2);
      expect(loadSchedules()[0].scanRetryAt).toBeUndefined();
      expect(loadSchedules()[0].nextRunAt).toBe(regular);
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(scan).toHaveBeenCalledTimes(2);
      expect(queue).not.toHaveBeenCalled();
    } finally {
      hook.unmount();
      useAppStore.setState({ ready });
      vi.useRealTimers();
    }
  });

  it("drops pending retries on edits and pause, and never retries a partial queue", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 5, 1, 8).getTime());
    const schedule = createCreatorDownloadSchedule({
      creator: { service: "patreon", id: "42", name: "Ada" },
      filters: { ...filters, skipExisting: false }, frequency: "daily", time: "09:00", weekday: 1,
    });
    const failure = { code: "network", message: "offline", retryable: true };
    const scan = vi.spyOn(api, "getCreatorDownloadPosts").mockRejectedValue(failure);
    const queue = vi.spyOn(api, "downloadCreatorPosts").mockRejectedValue(failure);
    const failNext = async () => {
      const row = loadSchedules()[0];
      clock.mockReturnValue(row.nextRunAt);
      await runCreatorDownloadSchedule(row, "scheduled");
      expect(loadSchedules()[0].scanRetryAt).toBe(Date.now() + 900_000);
    };
    await failNext();
    updateSchedule(schedule.id, { enabled: false });
    updateSchedule(schedule.id, { enabled: true });
    expect(loadSchedules()[0].scanRetryAt).toBeUndefined();
    await failNext();
    updateScheduleSettings(schedule.id, { ...schedule, time: "10:00" });
    expect(loadSchedules()[0].scanRetryAt).toBeUndefined();
    await failNext();
    const row = loadSchedules()[0];
    clock.mockReturnValue(row.scanRetryAt!);
    scan.mockResolvedValue({ items: [post("1")], offset: 0, hasMore: false });
    await runCreatorDownloadSchedule(row, "scheduled");
    expect(queue).toHaveBeenCalledOnce();
    expect(loadSchedules()[0].scanRetryAt).toBeUndefined();
    expect(useAppStore.getState().toasts.some((toast) => toast.message?.includes("Check Downloads"))).toBe(true);
    clock.mockReturnValue(row.nextRunAt);
    await runCreatorDownloadSchedule(loadSchedules()[0], "scheduled");
    expect(loadSchedules()[0].scanRetryAt).toBeUndefined();
  });
});
