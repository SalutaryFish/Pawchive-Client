import { invalidateDownloadCompletion } from "../../../shared/query/invalidation";
import { queryClient } from "../../../shared/lib/queryClient";
import { api } from "../../../shared/api";
import type { AppStore, AppStoreApi } from "../../../app/model/types";

let settingsSaveChain: Promise<void> = Promise.resolve();

export function createSettingsActions({
  get,
  set,
}: AppStoreApi): Pick<AppStore, "saveSettings"> {
  return {
    saveSettings: (patch, _options) => {
      if (!get().settingsLoaded) {
        get().reportError(
          new Error("the saved settings have not loaded"),
          "Settings not saved",
        );
        return Promise.resolve(false);
      }
      const previous = get().settings;
      const next = { ...previous, ...patch };
      set({ settings: next });
      const run = settingsSaveChain.then(async (): Promise<boolean> => {
        try {
          const saved = await api.saveSettings(next);
          if (saved.downloadDir !== previous.downloadDir) void invalidateDownloadCompletion(queryClient);
          // Ignore stale responses when another setting changed while this
          // request was in flight.
          if (get().settings === next) {
            set({ settings: saved });
          }
          return true;
        } catch (error) {
          if (get().settings !== next) return false;
          const persisted = await api.getSettings().catch(() => previous);
          const restored = persisted ?? previous;
          set({ settings: restored });
          get().reportError(error, "Could not save settings");
          return false;
        }
      });
      settingsSaveChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
