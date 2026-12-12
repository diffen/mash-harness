// The order of the projects in the sidebar. Pinned projects come first. The
// user can drag a project to another position in its group: a pinned project
// stays in the pinned group, and an unpinned project stays in the other group.

interface Ordered {
  path: string;
  pinned?: boolean;
}

// The projects with the pinned projects first. Each group keeps its order.
export function orderProjects<T extends Ordered>(projects: readonly T[]): T[] {
  return [...projects.filter((p) => p.pinned), ...projects.filter((p) => !p.pinned)];
}

// The projects after the user moves `path` to `slot` in its group. `slot` is a
// position between the rows of the group before the move: 0 is before the
// first row, and the number of rows is after the last row. The result is null
// when the order does not change.
export function moveProject<T extends Ordered>(projects: readonly T[], path: string, slot: number): T[] | null {
  const ordered = orderProjects(projects);
  const moving = ordered.find((p) => p.path === path);
  if (!moving) return null;
  const pinned = ordered.filter((p) => p.pinned);
  const others = ordered.filter((p) => !p.pinned);
  const group = moving.pinned ? pinned : others;
  const from = group.indexOf(moving);
  const bounded = Math.max(0, Math.min(group.length, Math.trunc(slot)));
  const to = bounded > from ? bounded - 1 : bounded;
  if (to === from) return null;
  const moved = group.filter((p) => p !== moving);
  moved.splice(to, 0, moving);
  return moving.pinned ? [...moved, ...others] : [...pinned, ...moved];
}

// The projects of `list` in the order of `current`. Projects that are not in
// `current` go after them, in their order in `list`. The pinned projects then
// come first. Thus a list from the backend gives its values (for example a new
// pin) and does not change the order that the user sees.
export function keepOrder<T extends Ordered>(current: readonly Ordered[], list: readonly T[]): T[] {
  const rank = new Map(current.map((p, index) => [p.path, index]));
  const key = (p: T, index: number) => rank.get(p.path) ?? current.length + index;
  const sorted = list.map((p, index) => ({ p, key: key(p, index) })).sort((a, b) => a.key - b.key);
  return orderProjects(sorted.map(({ p }) => p));
}

type Queue = <R>(task: () => Promise<R>) => Promise<R>;

// The project list requests that return the full list, and the moves of the
// user. A move shows the new order at once. Then its request saves exactly
// that order. Each move has a new revision. A full list from a request that
// started before the last move does not contain that move. Its values apply,
// but the order on the screen stays (keepOrder). A later reorder request then
// saves that order. The requests go through `queue`, one at a time.
export class ProjectOrder<P extends Ordered> {
  private revision = 0;
  private readonly queue: Queue;
  private readonly read: () => readonly P[];
  private readonly write: (projects: P[]) => void;

  constructor(queue: Queue, read: () => readonly P[], write: (projects: P[]) => void) {
    this.queue = queue;
    this.read = read;
    this.write = write;
  }

  // Send a request that returns the full project list, and apply the result.
  // Returns the project list of the state after the result.
  request(send: () => Promise<P[]>): Promise<P[]> {
    const revision = this.revision;
    return this.queue(async () => {
      const list = await send();
      this.write(revision === this.revision ? list : keepOrder(this.read(), list));
      return [...this.read()];
    });
  }

  // Move `path` to `slot` in its group (see moveProject). `reorder` saves the
  // order. When it fails, `reload` gets the saved list again.
  async move(path: string, slot: number, reorder: (paths: string[]) => Promise<P[]>, reload: () => Promise<P[]>): Promise<void> {
    const moved = moveProject(this.read(), path, slot);
    if (!moved) return;
    this.revision += 1;
    const paths = moved.map((p) => p.path);
    this.write(moved);
    try {
      await this.request(() => reorder(paths));
    } catch (e) {
      // Show the saved order again, unless a later move changed the order.
      await this.request(reload).catch(() => undefined);
      throw e;
    }
  }
}

// The drop slot for a pointer at `y`. `centers` are the vertical centers of
// the project rows of the group, from top to bottom.
export function dropSlot(centers: readonly number[], y: number): number {
  return centers.filter((center) => center < y).length;
}
