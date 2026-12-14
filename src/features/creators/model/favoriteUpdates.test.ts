import { expect, it } from "vitest";
import { acknowledgeFavorite, forgetFavorite, hasFavoriteUpdate } from "./favoriteUpdates";
import type { CreatorSummary } from "../../../shared/types";

it("marks only favorites with a newer archive update", () => {
  const creator = { service: "patreon", id: "42", is_favorite: true, updated: 20 } as CreatorSummary;
  acknowledgeFavorite("patreon", "42", 10);
  expect(hasFavoriteUpdate(creator)).toBe(true);
  expect(hasFavoriteUpdate({...creator, is_favorite: false})).toBe(false);
  acknowledgeFavorite("patreon", "42", 20);
  acknowledgeFavorite("patreon", "42", 9);
  expect(hasFavoriteUpdate(creator)).toBe(false);
  forgetFavorite("patreon", "42");
  expect(hasFavoriteUpdate({...creator, updated: 30})).toBe(false);
});
