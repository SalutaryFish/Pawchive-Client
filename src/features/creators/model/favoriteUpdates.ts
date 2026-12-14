import type { CreatorSummary } from "../../../shared/types";

// Keep the archive update marker, never a local visit timestamp or a list of pages.
const key = (service: string, id: string) => "pawchive-favorite-update:" + service + ":" + id;

export function acknowledgeFavorite(service: string, id: string, updated: number | null | undefined) {
  if (!updated) return;
  try {
    const name = key(service, id);
    if (Number(localStorage.getItem(name)) < updated) localStorage.setItem(name, String(updated));
  } catch { /* Optional marker. */ }
}

export function forgetFavorite(service: string, id: string) {
  try { localStorage.removeItem(key(service, id)); } catch { /* Optional marker. */ }
}

export function previousFavoriteUpdate(creator: CreatorSummary) {
  try { return Number(localStorage.getItem(key(creator.service, creator.id))) || 0; }
  catch { return 0; }
}

export function hasFavoriteUpdate(creator: CreatorSummary) {
  if (!creator.is_favorite || !creator.updated) return false;
  const previous = previousFavoriteUpdate(creator);
  return previous > 0 && creator.updated > previous;
}
