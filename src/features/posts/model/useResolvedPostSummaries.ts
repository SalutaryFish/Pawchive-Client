import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { api } from "../../../shared/api";
import { queryKeys } from "../../../shared/query/keys";
import type { PostSummary } from "../../../shared/types";

function postKey(post: PostSummary): string {
  return `${post.service}:${post.user}:${post.id}`;
}

/**
 * Resolve provider metadata for pending feed posts without delaying the feed.
 * Each post updates independently, so known posts render immediately and the
 * caller can re-run client filters as results arrive.
 */
export function useResolvedPostSummaries(
  posts: PostSummary[],
  enabled: boolean,
): PostSummary[] {
  const pending = useMemo(
    () => posts.filter((post) => post.mediaPending === true),
    [posts],
  );
  const queries = useQueries({
    queries: pending.map((post) => ({
      queryKey: queryKeys.resolvedPostSummary(
        post.service,
        post.user,
        post.id,
      ),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.getPostSummary({
          signal,
          service: post.service,
          creatorId: post.user,
          postId: post.id,
          resolveDriveInfo: true,
        }),
      enabled,
      staleTime: 600_000,
      retry: false,
    })),
  });
  const resolved = useMemo(() => {
    const map = new Map<string, PostSummary>();
    queries.forEach((query, index) => {
      const post = pending[index];
      if (post && query.data) map.set(postKey(post), query.data);
    });
    return map;
  }, [pending, queries]);

  return useMemo(
    () => posts.map((post) => resolved.get(postKey(post)) ?? post),
    [posts, resolved],
  );
}
