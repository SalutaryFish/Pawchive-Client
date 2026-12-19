import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, LoaderCircle, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { errorMessage, serviceLabel } from "../../../shared/lib/constants";
import { formatBytes } from "../../../shared/lib/format";
import { navigate } from "../../../shared/lib/router";
import { queryKeys } from "../../../shared/query/keys";
import type { DownloadRecord, Service } from "../../../shared/types";
import { Button, EmptyState } from "../../../shared/ui";
import { CreatorAvatar } from "../../creators/ui/CreatorVisuals";
import { MediaThumbnail } from "../../media/ui/MediaThumbnail";
import { buildLibrary, type CreatorGroup, type LibrarySort } from "../model/library";
import { useRevealMore } from "../model/useRevealMore";

/** Route segment for downloads that have no creator. */
export const NO_CREATOR = "-";

/** Completed downloads, read from SQLite without network enrichment. */
export function useLibraryRecords() {
  return useQuery({
    queryKey: queryKeys.offlineLibrary(),
    queryFn: () => api.listDownloads(true),
    networkMode: "always",
    refetchOnWindowFocus: "always",
  });
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function LibraryHome() {
  const records = useLibraryRecords();
  const blocked = useAppStore((state) => state.settings.blockedCreators ?? []);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<LibrarySort>("recent");
  const creators = useMemo(
    () =>
      buildLibrary(records.data ?? [], {
        sort,
        query,
        isBlocked: (service, id) => isCreatorBlocked(blocked, service, id),
      }),
    [blocked, query, records.data, sort],
  );
  const { count, more, sentinelRef } = useRevealMore(creators.length, 30, `${query}|${sort}`);
  const totals = useMemo(
    () => ({
      files: creators.reduce((sum, creator) => sum + creator.fileCount, 0),
      bytes: creators.reduce((sum, creator) => sum + creator.bytes, 0),
    }),
    [creators],
  );

  if (records.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <LoaderCircle className="h-6 w-6 animate-spin text-accent" />
      </div>
    );
  }
  if (records.isError) {
    return (
      <EmptyState
        icon={Download}
        title="Could not read your downloads"
        message={errorMessage(records.error)}
        action={<Button variant="secondary" onClick={() => void records.refetch()}>Try again</Button>}
      />
    );
  }
  if ((records.data ?? []).every((record) => record.status !== "completed")) {
    return (
      <EmptyState
        icon={Download}
        title="No downloads yet"
        message="Download a post, a creator or a playlist and it appears here, grouped by creator and post."
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search creators, posts and files…"
            aria-label="Search library"
            spellCheck={false}
            className="h-10 w-full rounded-lg border border-line bg-base pl-9 pr-3 text-xs text-ink outline-none transition placeholder:text-dim focus:border-accent/70"
          />
        </div>
        <select
          aria-label="Sort creators"
          value={sort}
          onChange={(event) => setSort(event.target.value as LibrarySort)}
          className="h-10 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
        >
          <option value="recent">Recent</option>
          <option value="name">Name</option>
          <option value="size">Size</option>
        </select>
      </div>
      <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-accent/80">
        {plural(creators.length, "creator")} · {plural(totals.files, "file")} · {formatBytes(totals.bytes)}
      </p>
      {creators.length === 0 ? (
        <EmptyState icon={Search} title="Nothing matches" message="Try another name, post title or file name." />
      ) : (
        <div className="space-y-2">
          {creators.slice(0, count).map((creator) => (
            <CreatorCard key={creator.key} creator={creator} />
          ))}
          {more ? <div ref={sentinelRef} className="h-px" aria-hidden="true" /> : null}
        </div>
      )}
    </div>
  );
}

function CreatorCard({ creator }: { creator: CreatorGroup }) {
  const open = () =>
    navigate({
      name: "downloads",
      service: creator.service,
      creatorId: creator.creatorId || NO_CREATOR,
    });
  return (
    <button
      type="button"
      onClick={open}
      aria-label={`Open ${creator.name}`}
      className="content-row block w-full rounded-xl2 border border-line/65 bg-card/60 p-3 text-left transition hover:border-accent/30 hover:bg-card active:bg-card"
    >
      <div className="flex items-center gap-3">
        {creator.creatorId ? (
          <CreatorAvatar service={creator.service as Service} id={creator.creatorId} name={creator.name} size="sm" />
        ) : (
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-elevated text-muted">
            <Download className="h-4 w-4" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold text-ink">{creator.name}</p>
          <p className="mt-0.5 truncate text-[10px] text-muted">
            {creator.creatorId ? `${serviceLabel(creator.service)} · ` : ""}
            {plural(creator.posts.length, "post")} · {plural(creator.fileCount, "file")} · {formatBytes(creator.bytes)}
          </p>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-dim" />
      </div>
      {creator.preview.length > 0 ? (
        <div className="mt-2.5 grid grid-cols-4 gap-1">
          {creator.preview.map((record: DownloadRecord) => (
            <div key={record.id} className="aspect-square overflow-hidden rounded-md bg-elevated">
              <MediaThumbnail
                kind="image"
                localPath={record.filePath}
                className="h-full w-full rounded-none"
              />
            </div>
          ))}
        </div>
      ) : null}
    </button>
  );
}
