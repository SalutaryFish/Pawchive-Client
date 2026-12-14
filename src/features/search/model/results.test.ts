import { expect, it } from "vitest";
import { rankLoaded } from "./results";
import type { PostSummary } from "../../../shared/types";
it("sorts across page boundaries with missing dates last", () => {
  const posts = [
    {title:"other", creatorName:"Z", excerpt:"cat", published:10},
    {title:"cat", creatorName:"B", excerpt:"", added:20},
    {title:"unknown", creatorName:"A", excerpt:""},
  ] as unknown as PostSummary[];
  for (const sort of ["newest", "relevance"]) {
    expect(rankLoaded(posts, sort, "cat")).toEqual([posts[1], posts[0], posts[2]]);
  }
  expect(rankLoaded(posts, "creator", "")[0]).toBe(posts[2]);
  expect(rankLoaded(posts, "oldest", "")).toEqual(posts);
});
