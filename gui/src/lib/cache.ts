import type { ConversationName, Project, Summary } from "./types";

// Cache an in-flight or resolved promise by key, and remove it on rejection so
// a later request can retry after a transient failure.
export function cachedPromise<T>(
  read: () => Record<string, Promise<T>>,
  write: (update: (current: Record<string, Promise<T>>) => Record<string, Promise<T>>) => void,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const existing = read()[key];
  if (existing) return existing;
  const promise = load();
  promise.catch(() =>
    write((current) => {
      if (current[key] !== promise) return current;
      const { [key]: _drop, ...rest } = current;
      return rest;
    }),
  );
  write((current) => ({ ...current, [key]: promise }));
  return promise;
}

// Worker state and conversation names have independent update orders.
// Save only the name fields so a late worker response still updates the turn.
export function mergeName<T extends ConversationName>(names: Map<string, ConversationName>, row: T): T {
  const saved = names.get(row.id);
  if ((saved?.name_revision ?? 0) > (row.name_revision ?? 0)) return { ...row, ...saved };
  if (row.name_revision && row.name_revision !== saved?.name_revision) {
    names.set(row.id, { id: row.id, name: row.name, name_revision: row.name_revision });
  }
  return row;
}

// Group one `conversations.list` result by project path, keeping the backend order.
export function groupByWorkspace(projects: Pick<Project, "path">[], summaries: Summary[]): Record<string, Summary[]> {
  const grouped: Record<string, Summary[]> = {};
  for (const project of projects) grouped[project.path] = [];
  for (const summary of summaries) {
    if (Object.hasOwn(grouped, summary.workspace)) grouped[summary.workspace].push(summary);
  }
  return grouped;
}
