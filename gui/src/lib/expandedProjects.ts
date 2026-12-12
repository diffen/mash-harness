// The projects that show their tasks in the sidebar. The app saves the list in
// localStorage, so a project that the user expanded is expanded again after a
// restart. All other projects start collapsed, so that the sidebar does not
// show the tasks of many projects.

export const EXPANDED_PROJECTS_KEY = "mash.expandedProjects";

// The saved list of expanded project paths. A missing or damaged value gives an
// empty list: all projects are collapsed.
export function parseExpandedProjects(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((path): path is string => typeof path === "string" && path !== ""))];
  } catch {
    return [];
  }
}

// The list after the user expands or collapses `path`. The same list when
// nothing changes.
export function withExpandedProject(list: readonly string[], path: string, expanded: boolean): readonly string[] {
  if (list.includes(path) === expanded) return list;
  return expanded ? [...list, path] : list.filter((p) => p !== path);
}
