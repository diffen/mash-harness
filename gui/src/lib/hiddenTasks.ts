// Hidden and favorite conversations are sidebar settings of the GUI. The CLI does not use them.

// The number of recent conversation rows that an expanded project shows before
// "Show all N conversations".
export const TASK_ROW_LIMIT = 5;

export interface SidebarTasks<T> {
  tasks: T[];
  hiddenCount: number;
  showingHidden: boolean;
  favoriteCount: number;
  showingFavorites: boolean;
}

// The conversations that a project shows in the sidebar. `hidden` and `favorites` can
// contain the identifiers of deleted conversations. These do not count.
export function sidebarTasks<T extends { id: string }>(
  conversations: T[],
  hidden: readonly string[],
  showHidden: boolean,
  favorites: readonly string[] = [],
  showFavorites = false,
): SidebarTasks<T> {
  const hiddenIds = new Set(hidden);
  const favoriteIds = new Set(favorites);
  const visible = conversations.filter((c) => !hiddenIds.has(c.id));
  const hiddenCount = conversations.length - visible.length;
  const showingHidden = showHidden && hiddenCount > 0;
  const favoriteCount = conversations.filter((c) => favoriteIds.has(c.id)).length;
  const showingFavorites = showFavorites && favoriteCount > 0;
  const base = showingHidden ? conversations : visible;
  const tasks = showingFavorites ? base.filter((c) => favoriteIds.has(c.id)) : base;
  return { tasks, hiddenCount, showingHidden, favoriteCount, showingFavorites };
}
