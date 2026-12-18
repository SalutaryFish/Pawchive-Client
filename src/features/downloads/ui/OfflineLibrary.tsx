import { useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { queryKeys } from "../../../shared/query/keys";
import { Button } from "../../../shared/ui";
import { ImageViewer } from "../../media/ui/ImageViewer";
import { attachmentFromDownload } from "../../media/model/attachments";
import type { Attachment, DownloadRecord } from "../../../shared/types";
import { DownloadRow } from "./DownloadRow";
import { compareDownloads, matchesMedia, type DownloadSort, type MediaFilter } from "../model/downloadFilters";
import { DownloadFilters } from "./DownloadFilters";

type Grouping = "post" | "creator" | "none";
const PAGE = 30;
const GROUPING_KEY = "pawchive-offline-grouping";

function savedGrouping(): Grouping {
  try {
    const value = localStorage.getItem(GROUPING_KEY);
    return value === "creator" || value === "none" ? value : "post";
  } catch {
    return "post";
  }
}

export function OfflineLibrary({ onClose }: { onClose: () => void }) {
  const [filter, setFilter] = useState("");
  // Typing stays responsive while the library re-filters and regroups.
  const query = useDeferredValue(filter);
  const [open, setOpen] = useState<string | null>(null);
  const [count, setCount] = useState(PAGE);
  const [grouping, setGrouping] = useState<Grouping>(savedGrouping);
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>("all");
  const [sort, setSort] = useState<DownloadSort>("newest");
  const [viewer, setViewer] = useState<{ images: Attachment[]; index: number } | null>(null);
  function resetList() {
    setOpen(null);
    setCount(PAGE);
  }
  const blocked = useAppStore(state => state.settings.blockedCreators);
  const downloads = useQuery({
    queryKey: queryKeys.offlineLibrary(), queryFn: () => api.listDownloads(true),
    networkMode: "always",
    refetchOnWindowFocus: "always",
  });
  const { entries, matches } = useMemo(() => {
    const search = query.trim().toLowerCase();
    const matches = (downloads.data ?? []).filter(row =>
      row.status === "completed" && !isCreatorBlocked(blocked, row.service, row.creatorId) &&
      matchesMedia(row, mediaFilter) && (!search ||
        [row.creatorName, row.title, row.fileName, row.service].some(value => value.toLowerCase().includes(search)))
    ).sort(compareDownloads(sort));

    const groups = new Map<string, DownloadRecord[]>();
    for (const row of matches) {
      const creator = [row.service, row.creatorId || row.creatorName || row.id];
      const key = grouping === "none" ? row.id : JSON.stringify(
        grouping === "creator" ? creator : [...creator, row.postId || null, row.postId ? null : row.id],
      );
      const files = groups.get(key);
      if (files) files.push(row);
      else groups.set(key, [row]);
    }
    const list = [...groups.entries()];
    if (sort === "name" && grouping === "creator") {
      list.sort(([, a], [, b]) => a[0].creatorName.localeCompare(b[0].creatorName));
    }
    return { entries: list, matches };
  }, [downloads.data, blocked, query, grouping, mediaFilter, sort]);

  // Rows are memoized, so the handler stays stable and reads the current
  // matches from a ref instead of changing identity on every render.
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const openImage = useCallback((record: DownloadRecord, files?: DownloadRecord[]) => {
    const images = (files ?? matchesRef.current).filter(file => file.mediaKind === "image");
    setViewer({
      images: images.map(file => attachmentFromDownload(file, null, true)),
      index: images.findIndex(file => file.id === record.id),
    });
  }, []);

  return <section className="mx-auto max-w-5xl space-y-4 pb-10">
    <div className="flex items-center justify-between gap-3">
      <h2 className="font-bold">Offline library</h2>
      <Button size="sm" variant="secondary" onClick={onClose}>Back to downloads</Button>
    </div>
    <input aria-label="Search offline library" placeholder="Search creators, posts and files…"
      value={filter} onChange={event => { setFilter(event.target.value); resetList(); }}
      className="h-10 w-full rounded-lg border border-line bg-base px-3 text-sm" />
    <div className="flex flex-wrap gap-2">
      <select
        aria-label="Group by" value={grouping}
        className="h-9 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
        onChange={event => {
          const next = event.target.value as Grouping;
          setGrouping(next);
          resetList();
          try {
            localStorage.setItem(GROUPING_KEY, next);
          } catch {
            // Keep the selection usable even if the webview denies storage.
          }
        }}
      >
        <option value="post">Group by post</option>
        <option value="creator">Group by creator</option>
        <option value="none">No grouping</option>
      </select>
      <DownloadFilters
        mediaFilter={mediaFilter} setMediaFilter={value => { setMediaFilter(value); resetList(); }}
        sort={sort} setSort={value => { setSort(value); resetList(); }}
      />
    </div>
    {downloads.isError ? <Button onClick={() => void downloads.refetch()}>Retry local library</Button> :
      downloads.isLoading ? "Reading downloads…" : !entries.length ? "No downloaded files match." : null}
    {entries.slice(0, count).map(([key, files]) => {
      const first = files[0];
      if (grouping === "none") return <DownloadRow key={key} record={first} offline onOpenImage={openImage} />;
      const name = first.creatorName || first.creatorId || "Unknown creator";
      return (
        <details key={key} className="rounded-xl2 border border-line bg-card p-3" open={open === key}>
          <summary className="cursor-pointer break-words text-sm" onClick={event => {
            event.preventDefault();
            setOpen(current => current === key ? null : key);
          }}>
            <strong>{grouping === "creator" ? name : first.title || first.fileName}</strong>
            <span className="ml-2 text-muted">
              {grouping === "post" && name + " · "}{first.service} · {files.length} {files.length === 1 ? "file" : "files"}
            </span>
          </summary>
          {open === key && <OfflineGroup files={files} onOpenImage={openImage} />}
        </details>
      );
    })}
    {count < entries.length && <Button onClick={() => setCount(count + PAGE)}>Show more</Button>}
    {viewer && <ImageViewer offlineOnly images={viewer.images}
      index={viewer.index} onIndexChange={index => setViewer(current => current ? { ...current, index } : null)}
      onClose={() => setViewer(null)} />}
  </section>;
}

function OfflineGroup({ files, onOpenImage }: {
  files: DownloadRecord[];
  onOpenImage: (file: DownloadRecord, files: DownloadRecord[]) => void;
}) {
  const [count, setCount] = useState(PAGE);
  const openInGroup = useCallback((record: DownloadRecord) => onOpenImage(record, files), [files, onOpenImage]);
  const first = files[0];
  const creator = useQuery({
    queryKey: queryKeys.creator(first.service, first.creatorId),
    queryFn: () => api.getCreator(first.service, first.creatorId),
    enabled: Boolean(first.service && first.creatorId), networkMode: "always", staleTime: 60000,
  });
  return <div className="mt-3 space-y-2">
    {creator.data && <p className="text-xs text-muted">{creator.data.name} · {creator.data.public_id ?? creator.data.id}
      {creator.data.favorited != null && " · " + creator.data.favorited + " favorites"}</p>}
    {files.slice(0, count).map(record => <DownloadRow key={record.id} record={record} offline onOpenImage={openInGroup} />)}
    {count < files.length && <Button size="sm" onClick={() => setCount(count + PAGE)}>Show more files</Button>}
  </div>;
}
