import type { DownloadSort, MediaFilter } from "../model/downloadFilters";

export function DownloadFilters({
  mediaFilter, setMediaFilter, sort, setSort,
}: {
  mediaFilter: MediaFilter;
  setMediaFilter: (filter: MediaFilter) => void;
  sort: DownloadSort;
  setSort: (value: DownloadSort) => void;
}) {
  return (
    <>
      <select
        value={mediaFilter}
        onChange={(event) =>
          setMediaFilter(event.target.value as MediaFilter)
        }
        aria-label="Filter by media type"
        className="h-9 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
      >
        <option value="all">All media</option>
        <option value="image">Images</option>
        <option value="video">Video</option>
        <option value="audio">Audio</option>
        <option value="file">Files</option>
      </select>
      <select
        value={sort}
        onChange={(event) =>
          setSort(event.target.value as DownloadSort)
        }
        aria-label="Sort downloads"
        className="h-9 rounded-lg border border-line bg-base px-2.5 text-xs text-ink outline-none focus:border-accent/70"
      >
        <option value="newest">Newest first</option>
        <option value="oldest">Oldest first</option>
        <option value="largest">Largest first</option>
        <option value="name">Name</option>
      </select>
    </>
  );
}
