import { Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppStore } from "../../../app/store";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { formatDuration } from "../../../shared/lib/format";
import { IconButton } from "../../../shared/ui";
import { forgetUnfinished, readUnfinished, unfinishedChanged } from "../model/unfinished";
import { playbackProgressKey } from "../model/queue";
import { usePlayerStore } from "../model/store";

export function ContinueWatching() {
  const settings = useAppStore(state => state.settings);
  const [rows, setRows] = useState(readUnfinished);
  useEffect(() => {
    const refresh = () => setRows(readUnfinished());
    window.addEventListener(unfinishedChanged, refresh);
    return () => window.removeEventListener(unfinishedChanged, refresh);
  }, []);
  const visible = rows.filter(({item}) =>
    !isCreatorBlocked(settings.blockedCreators, item.service, item.creatorId));
  if (!settings.resumePlayback || !visible.length) return null;
  return <section aria-label="Continue watching">
    <h2 className="mb-4 text-[10px] font-bold uppercase tracking-[0.2em] text-accent">Continue watching</h2>
    <div className="flex gap-3 overflow-x-auto pb-2">
      {visible.map(({ item, position, duration }) => (
        <div key={item.id} className="flex w-64 shrink-0 items-center rounded-xl2 border border-line bg-card p-3">
          <button className="min-w-0 flex-1 text-left" onClick={() => usePlayerStore.getState().enqueue([item], true)}>
            <span className="block truncate text-sm font-semibold">{item.title || item.fileName}</span>
            <span className="block truncate text-xs text-muted">{item.creatorName} · {item.fileName}</span>
            <span className="mt-2 flex items-center gap-2 text-xs tabular-nums text-accent">
              <Play size={12} />{formatDuration(position)} / {formatDuration(duration)}
            </span>
            <progress aria-label="Playback progress" className="block h-1 w-full mt-2 accent-accent" value={position} max={duration} />
          </button>
          <IconButton label={"Dismiss " + item.title} icon={X} size="sm"
            onClick={() => forgetUnfinished(playbackProgressKey(item))} />
        </div>
      ))}
    </div>
  </section>;
}
