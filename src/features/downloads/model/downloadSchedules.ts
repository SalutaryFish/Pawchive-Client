import { useEffect, useState } from "react";
import { isDesktop } from "../../../shared/lib/platform";
import { errorMessage, errorRetryable } from "../../../shared/lib/constants";
import { api } from "../../../shared/api";
import { useAppStore } from "../../../app/store";
import { queryClient } from "../../../shared/lib/queryClient";
import { invalidateDownloads } from "../../../shared/query/invalidation";
import type { CreatorDownloadResult, MediaKind, ScheduleBackup } from "../../../shared/types";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import {
  scanCreatorDownloadPosts,
  type CreatorDownloadFilters,
} from "./creatorDownload";

export type CreatorScheduleFrequency = "daily" | "weekly";

export interface CreatorDownloadSchedule {
  id: string;
  creator: { service: string; id: string; name: string };
  filters: CreatorDownloadFilters;
  frequency: CreatorScheduleFrequency;
  /** Local time in HH:MM. */
  time: string;
  /** 0 = Sunday, 6 = Saturday. Used for weekly schedules. */
  weekday: number;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  /** Anchor for recalculating the next local time after travel or edits. */
  scheduledFrom?: number;
  nextRunAt: number;
  /** One elapsed-time retry, independent of the regular local clock. */
  scanRetryAt?: number;
}

export const DOWNLOAD_SCHEDULES_KEY = "pawchive-creator-download-schedules";
export const DOWNLOAD_SCHEDULES_EVENT = "pawchive:download-schedules";

const MEDIA_KINDS: MediaKind[] = [
  "image",
  "video",
  "audio",
  "document",
  "other",
];

const SCAN_RETRY_DELAY = 15 * 60_000;
const runningSchedules = new Set<string>();
let lastRead: string | null | undefined = null;
let unsavedSchedules: CreatorDownloadSchedule[] | null = null;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parseTime(value: string): { hours: number; minutes: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return { hours: 9, minutes: 0 };
  const hours = Math.min(23, Math.max(0, Number(match[1])));
  const minutes = Math.min(59, Math.max(0, Number(match[2])));
  return { hours, minutes };
}

export function computeNextRun(
  now: number,
  frequency: CreatorScheduleFrequency,
  time: string,
  weekday: number,
): number {
  const { hours, minutes } = parseTime(time);
  const today = new Date(now);
  const weekly = frequency === "weekly";
  const target = Math.min(6, Math.max(0, Math.floor(weekday)));
  const days = weekly ? (target - today.getDay() + 7) % 7 : 0;
  // Construct each candidate from the original local time. An hour skipped
  // by DST today must not shift the clock on a later calendar date.
  const at = (offset: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, hours, minutes).getTime();
  const next = at(days);
  return next > now ? next : at(days + (weekly ? 7 : 1));
}

function normalizeSchedule(value: unknown): CreatorDownloadSchedule | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<CreatorDownloadSchedule>;
  if (
    !raw.creator ||
    typeof raw.creator.service !== "string" ||
    typeof raw.creator.id !== "string" ||
    typeof raw.creator.name !== "string" ||
    !raw.filters ||
    !Array.isArray(raw.filters.mediaKinds)
  ) {
    return null;
  }
  const mediaKinds = raw.filters.mediaKinds.filter((kind): kind is MediaKind =>
    MEDIA_KINDS.includes(kind as MediaKind),
  );
  if (mediaKinds.length === 0) return null;
  const maxPosts = Number(raw.filters.maxPosts);
  const nextRunAt = raw.nextRunAt;
  const frequency = raw.frequency === "weekly" ? "weekly" : "daily";
  const time = typeof raw.time === "string" ? raw.time : "09:00";
  const weekday = typeof raw.weekday === "number" && Number.isFinite(raw.weekday)
    ? Math.min(6, Math.max(0, Math.floor(raw.weekday)))
    : 1;
  const now = Date.now();
  const anchor = raw.scheduledFrom ?? raw.lastRunAt ?? raw.createdAt;
  const scheduledFrom = typeof anchor === "number" && Number.isFinite(new Date(anchor).getTime())
    ? anchor : now;
  const nextLocal = computeNextRun(scheduledFrom, frequency, time, weekday);
  // Older rows do not record when their clock settings were edited. Keep
  // overdue work and avoid introducing a spurious run based on an old edit.
  const legacy = raw.scheduledFrom === undefined;
  const keepSaved = typeof nextRunAt === "number" && Number.isFinite(nextRunAt) &&
    (nextRunAt <= scheduledFrom || (legacy && (nextRunAt <= now || nextLocal < now)));
  const regular = keepSaved ? nextRunAt : nextLocal;
  const retry = raw.scanRetryAt;
  return {
    id:
      typeof raw.id === "string" && raw.id
        ? raw.id
        : `${raw.creator.service}:${raw.creator.id}`,
    creator: {
      service: raw.creator.service,
      id: raw.creator.id,
      name: raw.creator.name || raw.creator.id,
    },
    filters: {
      fromDate: "",
      toDate: "",
      maxPosts: Number.isFinite(maxPosts)
        ? Math.min(500, Math.max(1, Math.floor(maxPosts)))
        : 50,
      keywords: Array.isArray(raw.filters.keywords)
        ? raw.filters.keywords.filter(
            (keyword): keyword is string => typeof keyword === "string",
          )
        : [],
      mediaKinds,
      skipUnavailable: Boolean(raw.filters.skipUnavailable),
      skipExisting: raw.filters.skipExisting !== false,
      order: raw.filters.order === "oldest" ? "oldest" : "newest",
    },
    frequency,
    time,
    weekday,
    enabled: raw.enabled !== false,
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : now,
    lastRunAt:
      typeof raw.lastRunAt === "number" && Number.isFinite(raw.lastRunAt)
        ? raw.lastRunAt
        : null,
    ...(!legacy ? { scheduledFrom } : {}),
    nextRunAt: regular,
    ...(raw.enabled !== false && !legacy && retry === scheduledFrom + SCAN_RETRY_DELAY &&
      retry < regular ? { scanRetryAt: retry } : {}),
  };
}

export function loadSchedules(): CreatorDownloadSchedule[] {
  if (unsavedSchedules) return unsavedSchedules;
  lastRead = undefined;
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(DOWNLOAD_SCHEDULES_KEY);
    const parsed = JSON.parse(raw ?? "[]");
    if (!Array.isArray(parsed)) return [];
    lastRead = raw;
    return parsed
      .map(normalizeSchedule)
      .filter((schedule): schedule is CreatorDownloadSchedule => Boolean(schedule));
  } catch {
    return [];
  }
}

export function saveSchedules(schedules: CreatorDownloadSchedule[]): void {
  try {
    // Never overwrite schedules we could not read or that another window
    // changed while this session was using its in-memory fallback.
    const store = window.localStorage;
    if (lastRead === undefined || (unsavedSchedules && store.getItem(DOWNLOAD_SCHEDULES_KEY) !== lastRead)) {
      throw new Error("Schedule storage changed");
    }
    const raw = JSON.stringify(schedules);
    store.setItem(DOWNLOAD_SCHEDULES_KEY, raw);
    lastRead = raw;
    unsavedSchedules = null;
  } catch {
    // Keep the latest due times so the next tick cannot replay a finished run.
    unsavedSchedules = schedules;
    useAppStore.getState().toast(
      "error",
      "Schedule changes are temporary",
      "Storage is unavailable. These changes may be lost when Pawchive closes.",
    );
  }
  window.dispatchEvent(new Event(DOWNLOAD_SCHEDULES_EVENT));
}

export function exportSchedules(): ScheduleBackup[] {
  const rows = loadSchedules();
  if (lastRead === undefined && !unsavedSchedules) throw new Error("Cannot read download schedules.");
  return rows.map(({ id, creator, frequency, time, weekday, filters }) => ({
    id, creator, frequency, time, weekday, filters,
  }));
}

export function importSchedules(rows: ScheduleBackup[]): number {
  if (!rows.length) return 0;
  const existing = loadSchedules();
  if (lastRead === undefined || unsavedSchedules) throw new Error("Schedule storage is unavailable.");
  const ids = new Set(existing.map((row) => row.id));
  const now = Date.now();
  const additions = rows.filter((row) => !ids.has(row.id)).map((row) => ({
    ...row, enabled: false, createdAt: now, lastRunAt: null, scheduledFrom: now,
    nextRunAt: computeNextRun(now, row.frequency, row.time, row.weekday),
  }));
  if (additions.length) saveSchedules([...existing, ...additions]);
  if (unsavedSchedules) throw new Error("Imported schedules could not be saved permanently.");
  return additions.length;
}

export function createCreatorDownloadSchedule({
  creator,
  filters,
  frequency,
  time,
  weekday,
}: {
  creator: { service: string; id: string; name: string };
  filters: CreatorDownloadFilters;
  frequency: CreatorScheduleFrequency;
  time: string;
  weekday: number;
}): CreatorDownloadSchedule {
  const now = Date.now();
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${now}-${Math.random().toString(36).slice(2)}`;
  const schedule: CreatorDownloadSchedule = {
    id,
    creator,
    filters: {
      ...filters,
      fromDate: "",
      toDate: "",
      skipExisting: filters.skipExisting !== false,
    },
    frequency,
    time,
    weekday,
    enabled: true,
    createdAt: now,
    lastRunAt: null,
    scheduledFrom: now,
    nextRunAt: computeNextRun(now, frequency, time, weekday),
  };
  saveSchedules([...loadSchedules(), schedule]);
  return schedule;
}

export function updateSchedule(
  id: string,
  patch: Partial<Pick<CreatorDownloadSchedule, "enabled">>,
): void {
  saveSchedules(
    loadSchedules().map((schedule) =>
      schedule.id === id ? { ...schedule, ...patch, scanRetryAt: undefined } : schedule,
    ),
  );
}

export function updateScheduleSettings(
  id: string,
  settings: {
    frequency: CreatorScheduleFrequency;
    time: string;
    weekday: number;
    filters: CreatorDownloadFilters;
  },
): void {
  const now = Date.now();
  saveSchedules(
    loadSchedules().map((schedule) =>
      schedule.id === id
        ? {
            ...schedule,
            frequency: settings.frequency,
            time: settings.time,
            weekday: settings.weekday,
            filters: {
              ...settings.filters,
              fromDate: "",
              toDate: "",
              skipExisting: settings.filters.skipExisting !== false,
            },
            scanRetryAt: undefined,
            scheduledFrom: now,
            nextRunAt: computeNextRun(
              now,
              settings.frequency,
              settings.time,
              settings.weekday,
            ),
          }
        : schedule,
    ),
  );
}

export function deleteSchedule(id: string): void {
  saveSchedules(loadSchedules().filter((schedule) => schedule.id !== id));
}

export function markScheduleRun(id: string, ranAt = Date.now()): void {
  saveSchedules(
    loadSchedules().map((schedule) =>
      schedule.id === id
        ? {
            ...schedule,
            scanRetryAt: undefined,
            scheduledFrom: ranAt,
            lastRunAt: ranAt,
            nextRunAt: computeNextRun(
              ranAt,
              schedule.frequency,
              schedule.time,
              schedule.weekday,
            ),
          }
        : schedule,
    ),
  );
}

export function describeSchedule(schedule: CreatorDownloadSchedule): string {
  if (schedule.frequency === "weekly") {
    const days = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ];
    return `Weekly on ${days[schedule.weekday] ?? "Monday"} at ${schedule.time}`;
  }
  return `Daily at ${schedule.time}`;
}

function deferFailedScan(schedule: CreatorDownloadSchedule): boolean {
  const rows = loadSchedules();
  const current = rows.find((row) => row.id === schedule.id);
  if (!current?.enabled || current.scheduledFrom !== schedule.scheduledFrom ||
      current.nextRunAt !== schedule.nextRunAt) return false;
  const now = Date.now();
  const regular = computeNextRun(now, current.frequency, current.time, current.weekday);
  const retry = now + SCAN_RETRY_DELAY;
  if (regular <= retry) return false;
  saveSchedules(rows.map((row) => row === current
    ? { ...row, scheduledFrom: now, nextRunAt: regular, scanRetryAt: retry }
    : row));
  return true;
}

/**
 * Run one scheduled creator download. Uses the newest matching posts and the
 * schedule's saved skip setting, so a schedule can either pick up only new
 * media or force a full refresh.
 */
export async function runCreatorDownloadSchedule(
  schedule: CreatorDownloadSchedule,
  trigger: "manual" | "scheduled" = "manual",
): Promise<CreatorDownloadResult | null> {
  if (runningSchedules.has(schedule.id)) return null;
  const blocked = useAppStore.getState().settings.blockedCreators;
  if (isCreatorBlocked(blocked, schedule.creator.service, schedule.creator.id)) {
    updateSchedule(schedule.id, { enabled: false });
    markScheduleRun(schedule.id);
    useAppStore.getState().toast(
      "info",
      "Scheduled download paused",
      `${schedule.creator.name} is blocked. Unblock the creator and re-enable the schedule.`,
    );
    return null;
  }
  runningSchedules.add(schedule.id);
  // A missed regular occurrence supersedes an overdue retry.
  const regularDue = trigger === "scheduled" && schedule.nextRunAt <= Date.now();
  let scanning = true;
  let deferred = false;
  let consumed = false;
  try {
    const filters = {
      ...schedule.filters,
      fromDate: "",
      toDate: "",
    };
    const scan = await scanCreatorDownloadPosts({
      service: schedule.creator.service,
      creatorId: schedule.creator.id,
      filters,
    });
    scanning = false;
    if (scan.posts.length === 0) {
      useAppStore.getState().toast(
        "info",
        "Scheduled download",
        `${schedule.creator.name}: no matching posts.`,
      );
      return null;
    }
    // Claim a scheduled run before queuing so a normal quit cannot replay a partial batch.
    if (schedule.scanRetryAt || trigger === "scheduled") {
      const current = loadSchedules().find((row) => row.id === schedule.id);
      if (!current?.enabled || current.nextRunAt !== schedule.nextRunAt || current.scanRetryAt !== schedule.scanRetryAt) {
        consumed = true;
        return null;
      }
      markScheduleRun(schedule.id);
      consumed = true;
    }
    const result = await api.downloadCreatorPosts({
      service: schedule.creator.service,
      creatorId: schedule.creator.id,
      postIds: scan.posts.map((post) => post.id),
      mediaKinds: filters.mediaKinds,
      skipExisting: filters.skipExisting,
    });
    void invalidateDownloads(queryClient);
    useAppStore.getState().toast(
      result.queued > 0 ? "success" : "info",
      "Scheduled download",
      result.queued > 0
        ? `${schedule.creator.name}: ${result.queued} new file${
            result.queued === 1 ? "" : "s"
          }.${result.folder ? ` Saved in ${result.folder}.` : ""}`
        : `${schedule.creator.name}: no new files.`,
    );
    return result;
  } catch (error) {
    deferred = scanning && regularDue && errorRetryable(error) === true && deferFailedScan(schedule);
    useAppStore.getState().toast(
      "error",
      `Scheduled download failed for ${schedule.creator.name}`,
      deferred
        ? `${errorMessage(error)} Pawchive will retry the scan once in 15 minutes.`
        : `${errorMessage(error)} Check Downloads before using Run now. The regular schedule continues.`,
    );
    return null;
  } finally {
    runningSchedules.delete(schedule.id);
    if (!deferred && !consumed) markScheduleRun(schedule.id);
  }
}

const WAKE_KEY = "pawchive-desktop-download-wake";

export function wakeEnabled() {
  try { return isDesktop && storage()?.getItem(WAKE_KEY) === "on"; }
  catch { return false; }
}

export function nextWake(rows: CreatorDownloadSchedule[]) {
  const enabled = rows.filter(row => row.enabled);
  return enabled.length ? Math.ceil(Math.min(...enabled.map(row => row.scanRetryAt ?? row.nextRunAt)) / 1000) : null;
}

let armed: number | null = null;
let wakeUpdate = Promise.resolve();
function syncWake() {
  if (!isDesktop) return;
  const at = wakeEnabled() && !unsavedSchedules ? nextWake(loadSchedules()) : null;
  if (at === armed) return;
  armed = at;
  wakeUpdate = wakeUpdate.then(() => api.armDownloadWake(at)).catch(() => {
    armed = null;
    useAppStore.getState().toast("error", "Could not update scheduled launch", "Keep Pawchive open for scheduled downloads.");
  });
}

export function setWakeEnabled(enabled: boolean) {
  if (!isDesktop) return;
  try {
    window.localStorage.setItem(WAKE_KEY, enabled ? "on" : "off");
    syncWake();
  } catch {
    useAppStore.getState().toast("error", "Could not save scheduled launch");
  }
}

/** Check enabled schedules once a minute while the app is open. */
export function useDownloadScheduler(): void {
  const ready = useAppStore((state) => state.ready);
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const tick = () => {
      if (disposed) return;
      syncWake();
      const now = Date.now();
      for (const schedule of loadSchedules()) {
        if (schedule.enabled && (schedule.scanRetryAt ?? schedule.nextRunAt) <= now) {
          void runCreatorDownloadSchedule(schedule, "scheduled");
        }
      }
    };
    tick();
    window.addEventListener(DOWNLOAD_SCHEDULES_EVENT, syncWake);
    // Mobile webviews can suspend timers for hours. A resume may deliver
    // several events in the same turn. runningSchedules guards the scan.
    const resume = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    const timer = window.setInterval(tick, 60_000);
    return () => {
      disposed = true;
      window.removeEventListener(DOWNLOAD_SCHEDULES_EVENT, syncWake);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
    };
  }, [ready]);
}

/** Read the schedule list and refresh when it changes from any view. */
export function useDownloadSchedules(): CreatorDownloadSchedule[] {
  const [schedules, setSchedules] = useState(() => loadSchedules());
  useEffect(() => {
    const sync = () => setSchedules(loadSchedules());
    window.addEventListener(DOWNLOAD_SCHEDULES_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(DOWNLOAD_SCHEDULES_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return schedules;
}
