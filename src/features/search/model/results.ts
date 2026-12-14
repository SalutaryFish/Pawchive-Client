import type { PostSummary } from "../../../shared/types";

// Mirror features/search/ranking.rs across the accumulated, deduplicated pages.
// Compute the comparison keys once per post, outside the sort comparator.
export function rankLoaded(posts: PostSummary[], sort: string, query: string) {
  const needle = query.trim().toLowerCase();
  const keys = posts.map(post => {
    const creator = post.creatorName?.toLowerCase() ?? "";
    const score = sort !== "relevance" ? 0 :
      (post.title.toLowerCase().includes(needle) ? 10 : 0) +
      (post.excerpt.toLowerCase().includes(needle) ? 3 : 0) +
      (creator.includes(needle) ? 2 : 0);
    return { post, creator, score, date: post.published ?? post.added };
  });
  return keys.sort((a, b) => {
    if (sort === "creator" && a.creator !== b.creator) return a.creator < b.creator ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    if (a.date == null || b.date == null) return Number(a.date == null) - Number(b.date == null);
    return sort === "oldest" ? a.date - b.date : b.date - a.date;
  }).map(row => row.post);
}
