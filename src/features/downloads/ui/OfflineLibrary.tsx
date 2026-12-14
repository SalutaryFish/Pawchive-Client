import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAppStore } from "../../../app/store";
import { api } from "../../../shared/api";
import { isCreatorBlocked } from "../../../shared/lib/blockedCreators";
import { queryKeys } from "../../../shared/query/keys";
import { Button } from "../../../shared/ui";
import type { DownloadRecord } from "../../../shared/types";
import { DownloadRow } from "./DownloadRow";

export function OfflineLibrary({ onClose }: { onClose: () => void }) {
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [count, setCount] = useState(30);
  const blocked = useAppStore(state => state.settings.blockedCreators);
  const downloads = useQuery({
    queryKey: queryKeys.offlineLibrary(), queryFn: () => api.listDownloads(true),
    networkMode: "always",
  });
  const posts = useMemo(() => {
    const groups = new Map<string, DownloadRecord[]>();
    const query = filter.trim().toLowerCase();
    for (const row of downloads.data ?? []) {
      if (row.status !== "completed" || isCreatorBlocked(blocked, row.service, row.creatorId)) continue;
      const key = JSON.stringify([row.service, row.creatorId, row.postId || row.id]);
      const files = groups.get(key);
      if (files) files.push(row);
      else groups.set(key, [row]);
    }
    return [...groups.values()].filter(files => files.some(row =>
      [row.creatorName, row.title, row.fileName, row.service].some(value => value.toLowerCase().includes(query))));
  }, [downloads.data, blocked, filter]);
  return <section className="mx-auto max-w-5xl space-y-4 pb-10">
    <div className="flex items-center justify-between gap-3">
      <h2 className="font-bold">Offline library</h2>
      <Button size="sm" variant="secondary" onClick={onClose}>Back to downloads</Button>
    </div>
    <input aria-label="Search offline library" placeholder="Search creators, posts and files…"
      value={filter} onChange={event => { setFilter(event.target.value); setCount(30); }}
      className="h-10 w-full rounded-lg border border-line bg-base px-3 text-sm" />
    {downloads.isError ? <Button onClick={() => void downloads.refetch()}>Retry local library</Button> :
      downloads.isLoading ? "Reading downloads…" : !posts.length ? "No downloaded posts match." : null}
    {posts.slice(0, count).map(files => <details className="rounded-xl2 border border-line bg-card p-3" key={files[0].id}
      open={open === files[0].id} onToggle={event => {
        if (event.currentTarget.open) setOpen(files[0].id);
        else setOpen(id => id === files[0].id ? null : id);
      }}>
      <summary className="cursor-pointer text-sm">
        <strong>{files[0].title || files[0].fileName}</strong>
        <span className="ml-2 text-muted">{files[0].creatorName} · {files[0].service} · {files.length} files</span>
      </summary>
      {open === files[0].id && <OfflinePost files={files} />}
    </details>)}
    {count < posts.length && <Button onClick={() => setCount(count + 30)}>Show more posts</Button>}
  </section>;
}

function OfflinePost({ files }: { files: DownloadRecord[] }) {
  const first = files[0];
  const creator = useQuery({
    queryKey: queryKeys.creator(first.service, first.creatorId),
    queryFn: () => api.getCreator(first.service, first.creatorId),
    enabled: Boolean(first.service && first.creatorId), networkMode: "always", staleTime: 60000,
  });
  return <div className="mt-3 space-y-2">
    {creator.data && <p className="text-xs text-muted">{creator.data.name} · {creator.data.public_id ?? creator.data.id}
      {creator.data.favorited != null && " · " + creator.data.favorited + " favorites"}</p>}
    {files.map(record => <DownloadRow key={record.id} record={record} offline />)}
  </div>;
}
