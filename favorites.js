/*
 * ARMUS - favorite teachers.
 * A personal, per-browser convenience (like a bookmark), so it lives in
 * localStorage rather than the database - it doesn't need to sync across
 * devices or be visible to anyone else.
 */

const ARMUS_FAVORITES_KEY = "armus_favorite_teachers";

// One list per person signed in on this browser (as in the app,
// mobile/lib/favorites.ts): with a single list, whoever signed in after
// someone else on a shared computer saw - and changed - that person's
// favourite teachers. The signed-in user is read straight from the
// Supabase session this browser keeps (these calls are synchronous). The
// list kept from before goes to the first account that uses it here.
function armusFavoritesKey() {
  let uid = null;
  try {
    const session = JSON.parse(localStorage.getItem("sb-rwdxubadjbwdsmrmgmkr-auth-token") || "null");
    uid = session && session.user && typeof session.user.id === "string" ? session.user.id : null;
  } catch {
    uid = null;
  }
  if (!uid) return ARMUS_FAVORITES_KEY;
  const own = `${ARMUS_FAVORITES_KEY}:${uid}`;
  try {
    const legacy = localStorage.getItem(ARMUS_FAVORITES_KEY);
    if (legacy !== null) {
      if (localStorage.getItem(own) === null) localStorage.setItem(own, legacy);
      localStorage.removeItem(ARMUS_FAVORITES_KEY);
    }
  } catch {
    // the old list just stays where it was
  }
  return own;
}

function armusGetFavorites() {
  try {
    const list = JSON.parse(localStorage.getItem(armusFavoritesKey())) || [];
    return Array.isArray(list) ? list.filter(id => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function armusIsFavorite(teacherId) {
  return armusGetFavorites().includes(teacherId);
}

// Returns the new favorited state (true = now favorited).
function armusToggleFavorite(teacherId) {

  const favorites = armusGetFavorites();
  const index = favorites.indexOf(teacherId);
  const nowFavorited = index === -1;

  if (nowFavorited) {
    favorites.push(teacherId);
  } else {
    favorites.splice(index, 1);
  }

  try {
    localStorage.setItem(armusFavoritesKey(), JSON.stringify(favorites));
  } catch {
    // localStorage full/unavailable - favoriting silently no-ops
  }

  return nowFavorited;
}
