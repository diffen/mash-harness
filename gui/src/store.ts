import { create } from "zustand";
import { call, logMessage, onBackendStarted, onExit, onNotification, restartBackend } from "./lib/backend";
import { BackendReplyError } from "./lib/pending";
import {
  DRAFTS_KEY,
  canRestore,
  canStart,
  clip,
  draftTitle,
  editDraft,
  findPossibleStarts,
  formValues,
  isChat,
  newTaskSelection,
  parseSelection,
  searchTasksSelection,
  withDraftId,
  nextUnsaved,
  parseDrafts,
  saveDrafts,
  type Draft,
  type DraftChange,
  type DraftPatch,
  type Selection,
  type Drafts,
  type Unsaved,
} from "./lib/drafts";
import { serialQueue } from "./lib/serial";
import { ProjectOrder } from "./lib/projectOrder";
import { EXPANDED_PROJECTS_KEY, parseExpandedProjects, withExpandedProject } from "./lib/expandedProjects";
import { cachedPromise, groupByWorkspace, mergeName } from "./lib/cache";
import { EMPTY_USAGE, UsageController, type FetchUsageOptions, type UsageSnapshot } from "./lib/usage";
import { patchSearchState, type ProjectSearchState } from "./lib/taskSearch";
import { patchOutputModeOverride } from "./lib/timelineView";
import { applyEvent, conversationState, loadedLogs, mergeLogs, newerSummary, newerWorker, recordChatModel, recordChatOutcome, recordPromotion, turnOfPath, type ChatOutcomes, type Entry } from "./lib/merge";
import { failPendingChatDraft, finishSteer, settleSteer, syncComposerMode, taskDraftKey } from "./lib/composer";
import { attachmentCopies, attachmentsLabel, withAttachments, type StagedAttachment } from "./lib/attachments";
import type {
  AcceptedLog,
  AskUserRecord,
  Catalog,
  ChatTurn,
  Conversion,
  ConversationName,
  Defaults,
  DefaultsSavePatch,
  Detail,
  EffortOptions,
  MashEvent,
  ModeTransition,
  ProbeResult,
  Project,
  ProviderUsage,
  Reopening,
  RequestEvent,
  Summary,
  TaskOutputMode,
  WorkerStatus,
} from "./lib/types";

export { conversationState };
export type { Entry };

// The `mash serve` protocol version that this app supports (PROTOCOL.md).
export const PROTOCOL_VERSION = 12;

export interface ConversationView {
  summary: Summary;
  entries: Entry[];
  logs: AcceptedLog[];
  // Text from conversation.get takes precedence over event copies, even when empty.
  canonicalLogs: AcceptedLog[];
  // Saved agent Q&A history from conversation.json.
  askUserHistory: AskUserRecord[];
  // The saved chat turns when the view loaded. Live turns arrive as events.
  chat: ChatTurn[];
  taskSteers: Detail["task_steers"];
  conversions: Conversion[];
  // The saved follow-ups when the view loaded. Live follow-ups arrive as `reopen` events.
  reopenings: Reopening[];
  // The saved mode transitions when the view loaded. Live transitions arrive as `mode_change` events.
  modeTransitions: ModeTransition[];
  // The outcomes of the chat turns that ended after the view loaded.
  chatOutcomes: ChatOutcomes;
  loaded: boolean;
}

export type { Selection };
export { newTaskSelection, searchTasksSelection };

export interface Toast {
  // A new toast has a new ID. The toast timer starts again for it.
  id: number;
  text: string;
  // The text for the app log, when it must differ from `text`.
  logText?: string;
  action?: { label: string; ariaLabel: string; run(): void };
  // Move the keyboard focus to the action when the toast opens.
  focusAction?: boolean;
  // Called when the toast closes or a different toast replaces it.
  onClose?(): void;
}

// The start of a new conversation from a draft, by draft ID. Not saved.
export type StartState = { project: string } & (
  | { state: "starting"; task: string; requestedAt: string }
  // The backend replied with an error. No conversation started.
  | { state: "failed"; error: string }
  // No reply came. A conversation can exist. `matches` are the identifiers of
  // possible matches. A match does not prove that this draft started.
  | { state: "unknown"; task: string; requestedAt: string; matches: string[] }
);

export interface UndoDiscard {
  id: string;
  project: string;
  draft: Draft;
  // Gives the focus back to the place where the user discarded the draft.
  returnFocus(): void;
}

export interface State {
  canRename: boolean;
  renameTarget: Summary | null;
  connected: boolean;
  backendGeneration: number;
  backendError: string | null;
  projects: Project[];
  conversations: Record<string, Summary[]>; // by project path
  views: Record<string, ConversationView>; // by conversation id
  workers: Record<string, WorkerStatus>; // by conversation id
  selection: Selection;
  knownProviders: string[];
  providers: ProbeResult[] | null;
  providerUsage: UsageSnapshot;
  defaults: Defaults | null;
  // The home directory of the backend. Preferences read model lists for it
  // when no project is open.
  home: string | null;
  catalogs: Record<string, Promise<Catalog>>;
  efforts: Record<string, Promise<EffortOptions>>;
  sidebarOpen: boolean;
  // The paths of the projects that show their conversations in the sidebar. Saved in
  // localStorage. Other projects are collapsed, also after a restart.
  expandedProjects: readonly string[];
  // Projects that show their hidden conversations. This lasts until the app restarts.
  showHidden: Record<string, boolean>; // by project path
  // Projects that filter their list to favorites. This lasts until the app restarts.
  showFavorites: Record<string, boolean>; // by project path
  // Per-project query and checkbox overrides on the Search conversations screen.
  searchPrefs: Record<string, ProjectSearchState>; // by project path
  // Session-only output detail overrides, by conversation id.
  outputModeOverrides: Record<string, TaskOutputMode>;
  // Optional timeline anchor to scroll into view after opening a conversation from search.
  // `settled` becomes true only when the `conversation.get` started by the click completes.
  pendingScroll: { conversation: string; targetId: string; settled: boolean } | null;
  toast: Toast | null;
  // New conversation drafts, by draft ID. A project can have many. Saved in localStorage.
  drafts: Drafts;
  // Drafts with changes that the last storage write did not save.
  unsavedDrafts: Unsaved;
  // The error of the storage write that started the unsaved condition.
  draftSaveError: string | null;
  starts: Record<string, StartState>; // by draft ID
  // The latest discard that the user can undo.
  undo: UndoDiscard | null;
  // Preferences dialog visibility and optional target section to scroll into view.
  preferencesOpen: boolean;
  preferencesSection: "general" | "speech" | null;

  init(): Promise<void>;
  restart(): Promise<void>;
  setToast(text: string | null): void;
  showToast(toast: Omit<Toast, "id">): void;
  closeToast(): void;
  updateDraft(id: string, project: string, patch: DraftPatch): void;
  discardDraft(id: string, returnFocus: () => void, byKeyboard: boolean): void;
  undoDiscard(): void;
  startTask(id: string): Promise<void>;
  select(selection: Selection): void;
  openConversationAt(project: string, id: string, anchor?: string | null): void;
  clearPendingScroll(conversation: string): void;
  setSearchPrefs(project: string, patch: Partial<ProjectSearchState>): void;
  resetSearchPrefs(project: string): void;
  setConversationOutputMode(id: string, mode: TaskOutputMode): void;
  forgetConversationOutputMode(id: string): void;
  addProject(path: string): Promise<void>;
  removeProject(path: string): Promise<void>;
  setProjectPinned(path: string, pinned: boolean): Promise<void>;
  // Moves a project to a slot in its group. See moveProject in lib/projectOrder.
  moveProject(path: string, slot: number): Promise<void>;
  setTaskHidden(project: string, id: string, hidden: boolean): Promise<void>;
  setShowHidden(project: string, show: boolean): void;
  setTaskFavorite(project: string, id: string, favorite: boolean): Promise<void>;
  setShowFavorites(project: string, show: boolean): void;
  refreshConversations(project: string): Promise<void>;
  openConversation(id: string): Promise<void>;
  probeProviders(): Promise<ProbeResult[]>;
  fetchProviderUsage(): Promise<ProviderUsage[] | null>;
  fetchProviderUsageFor(provider: string, options?: FetchUsageOptions): Promise<ProviderUsage | null>;
  savePreferences(values: DefaultsSavePatch): Promise<void>;
  openPreferences(section?: "general" | "speech"): void;
  closePreferences(): void;
  catalog(provider: string, workspace: string): Promise<Catalog>;
  effortOptions(provider: string, workspace: string, model: string | null): Promise<EffortOptions>;
  setSidebarOpen(open: boolean): void;
  setProjectExpanded(path: string, expanded: boolean): void;
}

// Recent live events for each conversation. A view that loads its saved
// history adds the newer live events from here.
const backlog = new Map<string, MashEvent[]>();
const historyLoads = new Map<string, number>();
const BACKLOG_LIMIT = 3000;
const IDLE: WorkerStatus = { alive: false, busy: false, pending_request: null };
// True while this tab restarts the backend. See onBackendStarted.
let restarting = false;
// Requests that read or change the saved project list run one at a time. Each
// queued operation also applies its response to the state before the next
// request starts. Thus the state gets the results in the order of the saved
// changes, and an older project list cannot replace a newer hidden list.
const projectRequest = serialQueue();
// Requests that return the full project list, and the moves of the user. A
// list from a request that started before a later move keeps the order on the
// screen. See ProjectOrder.
const projectOrder = new ProjectOrder<Project>(
  projectRequest,
  () => useStore.getState().projects,
  (projects) => useStore.setState({ projects }),
);

function readSelection(): Selection {
  try {
    return parseSelection(localStorage.getItem("mash.selection"));
  } catch {
    return null;
  }
}

// Remove the unsent pasted copies among `paths` (PROTOCOL.md 4.9). The
// backend keeps a copy that a conversation uses. A failure only leaves a file
// in the ignored `.mash/attachments/` folder, so it goes to the app log.
export function discardAttachmentCopies(workspace: string, paths: readonly string[]) {
  const copies = attachmentCopies(paths);
  if (!copies.length) return;
  call("attachments.discard", { workspace, paths: copies }).catch((e) =>
    logMessage("warning", `Mash cannot remove unsent attachment copies in ${workspace}: ${(e as Error).message}`),
  );
}

// Save the selection, so that a reload opens the same conversation or draft form. All
// code that changes the selection uses this function.
function storeSelection(selection: Selection) {
  try {
    localStorage.setItem("mash.selection", JSON.stringify(selection));
  } catch {
    // The setting is a convenience. It is not required.
  }
}

function readSidebarOpen(): boolean {
  try {
    return localStorage.getItem("mash.sidebarOpen") !== "false";
  } catch {
    return true;
  }
}

function readExpandedProjects(): string[] {
  try {
    return parseExpandedProjects(localStorage.getItem(EXPANDED_PROJECTS_KEY));
  } catch {
    return [];
  }
}

function storeExpandedProjects(list: readonly string[]) {
  try {
    localStorage.setItem(EXPANDED_PROJECTS_KEY, JSON.stringify(list));
  } catch {
    // The setting is a convenience. It is not required.
  }
}

function readDrafts(): Drafts {
  try {
    return parseDrafts(localStorage.getItem(DRAFTS_KEY));
  } catch {
    return {};
  }
}

const initialSelection = readSelection();

// Access to localStorage itself can throw. saveDrafts catches the error.
const draftStorage = { setItem: (key: string, value: string) => localStorage.setItem(key, value) };
let nextToastId = 1;
// Retries a failed draft write while a change is not saved.
let retryTimer: ReturnType<typeof setInterval> | null = null;
const RETRY_MS = 10_000;

const names = new Map<string, ConversationName>();
const withName = (row: Summary) => mergeName(names, row);

export function applyRename(change: ConversationName) {
  mergeName(names, change);
  useStore.setState((s) => {
    const view = s.views[change.id];
    const project = Object.keys(s.conversations).find((p) => s.conversations[p].some((c) => c.id === change.id));
    return {
      conversations: project ? { ...s.conversations, [project]: s.conversations[project].map(withName) } : s.conversations,
      views: view ? { ...s.views, [change.id]: { ...view, summary: withName(view.summary) } } : s.views,
    };
  });
}

function upsertSummary(list: Summary[] | undefined, summary: Summary): Summary[] {
  const rest = (list || []).filter((s) => s.id !== summary.id);
  return [summary, ...rest].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
}

export const useStore = create<State>((set, get) => ({
  canRename: false,
  renameTarget: null,
  connected: false,
  backendGeneration: 0,
  backendError: null,
  projects: [],
  conversations: {},
  views: {},
  workers: {},
  selection: initialSelection,
  knownProviders: [],
  providers: null,
  providerUsage: EMPTY_USAGE,
  defaults: null,
  home: null,
  catalogs: {},
  efforts: {},
  sidebarOpen: readSidebarOpen(),
  expandedProjects: readExpandedProjects(),
  showHidden: {},
  showFavorites: {},
  searchPrefs: {},
  outputModeOverrides: {},
  pendingScroll: null,
  toast: null,
  drafts: readDrafts(),
  unsavedDrafts: {},
  draftSaveError: null,
  starts: {},
  undo: null,
  preferencesOpen: false,
  preferencesSection: null,

  async init() {
    try {
      // A new backend has new worker status versions. Forget the old statuses.
      set({ workers: {} });
      names.clear();
      const hello = await call<{ features?: { conversation_names?: boolean }; home?: string; protocol?: number; providers?: string[] }>("hello");
      // PROTOCOL.md: a client stops if it does not support the protocol version.
      if (hello.protocol !== PROTOCOL_VERSION) {
        throw new Error(`The mash backend uses protocol version ${hello.protocol ?? "unknown"}. This app needs version ${PROTOCOL_VERSION}. Use the same mash version for the app and the backend.`);
      }
      set({
        connected: true,
        backendError: null,
        canRename: !!hello.features?.conversation_names,
        home: hello.home ?? null,
        knownProviders: Array.isArray(hello.providers) ? hello.providers : [],
      });
      // The project list goes into the state in its queued operation, before a
      // later hide request can start. A later response for defaults.get does
      // not apply an older project list. When the user moved a project during
      // the request, the list keeps the order on the screen, and the rest of
      // the start uses that list.
      const [projects, defaults] = await Promise.all([
        projectOrder.request(() => call<Project[]>("projects.list")),
        call<Defaults>("defaults.get"),
      ]);
      set({ defaults });
      if (projects.length) {
        const all = await call<Summary[]>("conversations.list");
        set((s) => {
          const targets = s.projects.length ? s.projects : projects;
          const byProject = groupByWorkspace(targets, all.map(withName));
          const workers = { ...s.workers };
          for (const c of all) if (c.worker) workers[c.id] = newerWorker(s.workers[c.id], c.worker);
          let starts = s.starts;
          for (const [id, start] of Object.entries(s.starts)) {
            if (start.state !== "unknown" || !Object.hasOwn(byProject, start.project)) continue;
            starts = {
              ...starts,
              [id]: { ...start, matches: findPossibleStarts(byProject[start.project], start.project, start.task, start.requestedAt).map((c) => c.id) },
            };
          }
          return { conversations: { ...s.conversations, ...byProject }, workers, starts };
        });
      }
      let selection = get().selection;
      if (selection && !projects.some((p) => p.path === selection!.project)) selection = null;
      if (!selection && projects.length) selection = newTaskSelection(projects[0].path);
      storeSelection(selection);
      set({ selection });
      if (selection?.conversation) {
        await get().openConversation(selection.conversation).catch(() => {
          const form = newTaskSelection(selection!.project);
          storeSelection(form);
          set({ selection: form });
        });
      }
      get().probeProviders().catch(() => undefined);
    } catch (e) {
      set({ connected: false, backendError: (e as Error).message });
    }
  },

  async restart() {
    restarting = true;
    try {
      usageController.reset();
      set((s) => ({
        backendGeneration: s.backendGeneration + 1,
        backendError: null,
        views: {},
        workers: {},
        catalogs: {},
        efforts: {},
        knownProviders: [],
      }));
      try {
        await restartBackend();
      } catch (e) {
        set({ connected: false, backendError: `Cannot restart the mash backend: ${(e as Error).message}` });
        return;
      }
      await get().init();
    } finally {
      restarting = false;
    }
  },

  setToast(text) {
    if (text) get().showToast({ text });
    else get().closeToast();
  },

  showToast(toast) {
    // The log shows what the user saw. Most toasts are errors.
    logMessage("info", `Shown to the user: ${toast.logText ?? toast.text}`);
    const previous = get().toast;
    // Only the latest toast can be undone. A different toast ends the undo.
    set({ toast: { ...toast, id: nextToastId++ }, undo: null });
    previous?.onClose?.();
  },

  closeToast() {
    const previous = get().toast;
    if (!previous) return;
    set({ toast: null, undo: null });
    previous.onClose?.();
  },

  updateDraft(id, project, patch) {
    const s = get();
    // Mash already sent the values of a draft that starts. They must not change.
    if (s.starts[id]?.state === "starting") return;
    const draft = editDraft(s.drafts[id], patch, new Date().toISOString(), project, s.defaults);
    const { [id]: _old, ...rest } = s.drafts;
    const { [id]: start, ...starts } = s.starts;
    set({
      drafts: draft ? { ...rest, [id]: draft } : rest,
      // A change ends the "failed" and "unknown" messages of the last start.
      starts: start && start.state !== "starting" ? starts : s.starts,
    });
    // Undo must not replace newer text in the same form.
    if (s.undo?.id === id) get().closeToast();
    persistDrafts({ id, project: draft?.project ?? project });
  },

  discardDraft(id, returnFocus, byKeyboard) {
    const s = get();
    const draft = s.drafts[id];
    if (!draft || s.starts[id]?.state === "starting") return;
    const { [id]: _old, ...drafts } = s.drafts;
    const { [id]: _start, ...starts } = s.starts;
    set({ drafts, starts });
    const project = draft.project;
    const saved = persistDrafts({ id, project });
    const name = projectName(project);
    const title = clip(draftTitle(draft.task) || attachmentsLabel(draft.attachments), 40);
    const what = title ? `Draft discarded in ${name}: "${title}"` : `Draft discarded in ${name}`;
    get().showToast({
      text: saved ? what : `${what}. But mash cannot save this change, so the old draft can come back after a reload.`,
      // The app log must not keep text of a draft that the user discarded.
      logText: `Draft discarded in ${name}.${saved ? "" : " Mash cannot save this change."}`,
      action: { label: "Undo", ariaLabel: `Undo the discard of the draft in ${name}`, run: () => get().undoDiscard() },
      focusAction: byKeyboard,
      onClose: () => {
        returnFocus();
        // Remove the pasted copies only after the Undo time, and only if the
        // user did not restore the draft.
        if (get().drafts[id] !== draft) discardAttachmentCopies(project, draft.attachments ?? []);
      },
    });
    // showToast cleared the earlier undo. Only this discard can be undone.
    set({ undo: { id, project, draft, returnFocus } });
  },

  undoDiscard() {
    const s = get();
    const undo = s.undo;
    if (undo && canRestore(s.drafts, undo)) {
      set({ drafts: { ...s.drafts, [undo.id]: undo.draft } });
      persistDrafts({ id: undo.id, project: undo.project });
    }
    // closeToast gives the focus back.
    if (s.toast) get().closeToast();
    else set({ undo: null });
  },

  async startTask(id) {
    const s = get();
    const draft = s.drafts[id];
    if (!draft || s.starts[id]?.state === "starting") return;
    const project = draft.project;
    const values = formValues(s.defaults, draft);
    if (!canStart(values)) return;
    let task = values.task.trim();
    const requestedAt = new Date().toISOString();
    const onForm = () => get().selection?.draft === id && !get().selection?.conversation;
    setStart(id, { project, state: "starting", task, requestedAt });
    // Copy the attached files into the project first (PROTOCOL.md 4.9). No
    // conversation exists yet, so each failure here is a failed start.
    if (values.attachments.length) {
      try {
        const { attachments } = await call<{ attachments: StagedAttachment[] }>("attachments.stage", {
          workspace: project,
          items: values.attachments.map((path) => ({ path })),
        });
        task = withAttachments(task, attachments);
      } catch (e) {
        const message = `Mash cannot attach the files. ${(e as Error).message}`;
        setStart(id, { project, state: "failed", error: message });
        if (!onForm()) get().setToast(`Cannot start the conversation in ${projectName(project)}: ${message}`);
        return;
      }
    }
    try {
      const { id: conversation } = await call<{ id: string }>("conversation.start", {
        workspace: project,
        task,
        // A chat (no reviewer) has no review limit.
        settings: values.brainstorm
          ? { mode: "brainstorm", brainstorm: values.brainstorm, yolo: values.yolo }
          : isChat(values)
            ? { roles: values.roles, yolo: values.yolo }
            : { roles: values.roles, max_reviews: values.max_reviews, yolo: values.yolo },
        debug: values.debug,
      });
      // Only a confirmed start removes the draft.
      setStart(id, null);
      const { [id]: _old, ...drafts } = get().drafts;
      set({ drafts });
      persistDrafts({ id, project });
      // Do not move a user who went to a different conversation or draft during the start.
      if (onForm()) get().select({ project, conversation });
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof BackendReplyError) {
        setStart(id, { project, state: "failed", error: message });
        if (!onForm()) get().setToast(`Cannot start the conversation in ${projectName(project)}: ${message}`);
      } else {
        logMessage("warning", `No reply from ${project}. The conversation might have started. ${message}`);
        const matches = findPossibleStarts(get().conversations[project] ?? [], project, task, requestedAt).map((c) => c.id);
        setStart(id, { project, state: "unknown", task, requestedAt, matches });
      }
    }
  },

  select(next) {
    const selection = withDraftId(next);
    storeSelection(selection);
    set({ selection, pendingScroll: null });
    if (selection?.conversation) get().openConversation(selection.conversation).catch((e) => get().setToast(e.message));
  },

  openConversationAt(project, id, anchor) {
    const selection: Selection = { project, conversation: id };
    const scrollRequest = anchor ? { conversation: id, targetId: anchor, settled: false } : null;
    storeSelection(selection);
    set({ selection, pendingScroll: scrollRequest });
    get()
      .openConversation(id)
      .then(
        () => {
          if (scrollRequest && get().pendingScroll === scrollRequest) {
            set({ pendingScroll: { ...scrollRequest, settled: true } });
          }
        },
        (e) => {
          if (scrollRequest && get().pendingScroll === scrollRequest) set({ pendingScroll: null });
          get().setToast(e.message);
        },
      );
  },

  clearPendingScroll(conversation) {
    if (get().pendingScroll?.conversation === conversation) set({ pendingScroll: null });
  },

  setSearchPrefs(project, patch) {
    set((s) => ({
      searchPrefs: {
        ...s.searchPrefs,
        [project]: patchSearchState(s.searchPrefs[project], patch, s.defaults),
      },
    }));
  },

  resetSearchPrefs(project) {
    set((s) => {
      if (!(project in s.searchPrefs)) return {};
      const { [project]: _removed, ...searchPrefs } = s.searchPrefs;
      return { searchPrefs };
    });
  },

  setConversationOutputMode(id, mode) {
    set((s) => ({
      outputModeOverrides: patchOutputModeOverride(s.outputModeOverrides, id, mode, s.defaults),
    }));
  },

  forgetConversationOutputMode(id) {
    set((s) => {
      if (!(id in s.outputModeOverrides)) return {};
      const { [id]: _removed, ...outputModeOverrides } = s.outputModeOverrides;
      return { outputModeOverrides };
    });
  },

  async addProject(path) {
    const project = await projectRequest(async () => {
      const added = await call<Project>("projects.add", { path });
      const selection = newTaskSelection(added.path);
      storeSelection(selection);
      set((s) => ({
        projects: s.projects.some((p) => p.path === added.path) ? s.projects : [...s.projects, added],
        selection,
      }));
      return added;
    });
    // A project that the user adds shows its conversations.
    get().setProjectExpanded(project.path, true);
    await get().refreshConversations(project.path);
  },

  async removeProject(path) {
    await projectRequest(async () => {
      await call("projects.remove", { path });
      if (get().selection?.project === path) storeSelection(null);
      get().setProjectExpanded(path, false);
      set((s) => {
        const { [path]: _hidden, ...showHidden } = s.showHidden;
        const { [path]: _favorites, ...showFavorites } = s.showFavorites;
        const { [path]: _search, ...searchPrefs } = s.searchPrefs;
        return {
          projects: s.projects.filter((p) => p.path !== path),
          selection: s.selection?.project === path ? null : s.selection,
          showHidden,
          showFavorites,
          searchPrefs,
        };
      });
    });
  },

  async setProjectPinned(path, pinned) {
    await projectOrder.request(() => call<Project[]>("projects.pin", { path, pinned }));
  },

  async moveProject(path, slot) {
    // The row goes to its new position at once. The saved order follows.
    await projectOrder.move(
      path,
      slot,
      (paths) => call<Project[]>("projects.reorder", { paths }),
      () => call<Project[]>("projects.list"),
    );
  },

  async setTaskHidden(project, id, hidden) {
    await projectRequest(async () => {
      const updated = await call<Project>("projects.hide", { path: project, id, hidden });
      set((s) => ({ projects: s.projects.map((p) => (p.path === updated.path ? updated : p)) }));
    });
  },

  setShowHidden(project, show) {
    set((s) => ({ showHidden: { ...s.showHidden, [project]: show } }));
  },

  async setTaskFavorite(project, id, favorite) {
    await projectRequest(async () => {
      const updated = await call<Project>("projects.favorite", { path: project, id, favorite });
      set((s) => ({ projects: s.projects.map((p) => (p.path === updated.path ? updated : p)) }));
    });
  },

  setShowFavorites(project, show) {
    set((s) => ({ showFavorites: { ...s.showFavorites, [project]: show } }));
  },

  async refreshConversations(project) {
    const list = (await call<Summary[]>("conversations.list", { workspace: project })).map(withName);
    set((s) => {
      const workers = { ...s.workers };
      for (const c of list) if (c.worker) workers[c.id] = newerWorker(s.workers[c.id], c.worker);
      // Possible matches for a start with no reply. No match removes a draft.
      let starts = s.starts;
      for (const [id, start] of Object.entries(s.starts)) {
        if (start.state !== "unknown" || start.project !== project) continue;
        starts = { ...starts, [id]: { ...start, matches: findPossibleStarts(list, project, start.task, start.requestedAt).map((c) => c.id) } };
      }
      return { conversations: { ...s.conversations, [project]: list }, workers, starts };
    });
  },

  async openConversation(id) {
    historyLoads.set(id, (historyLoads.get(id) ?? 0) + 1);
    const finish = () => {
      const remaining = (historyLoads.get(id) ?? 1) - 1;
      if (remaining) historyLoads.set(id, remaining);
      else historyLoads.delete(id);
      return remaining > 0;
    };
    set((s) => {
      const view = s.views[id];
      return view?.loaded ? { views: { ...s.views, [id]: { ...view, loaded: false } } } : s;
    });
    let detail: Detail;
    try {
      detail = await call<Detail>("conversation.get", { id });
    } catch (error) {
      if (!finish()) set((s) => {
        const view = s.views[id];
        return view ? { views: { ...s.views, [id]: { ...view, loaded: true } } } : s;
      });
      throw error;
    }
    const stillLoading = finish();
    let entries: Entry[] = [];
    let last = 0;
    for (const event of detail.events) {
      entries = applyEvent(entries, { ...event, final: event.type === "stream" ? true : undefined } as MashEvent);
      last = Math.max(last, event.seq ?? 0);
    }
    const live = backlog.get(id) || [];
    for (const event of live) if ((event.seq ?? 0) > last) entries = applyEvent(entries, event);
    const {
      events: _events,
      logs,
      worker,
      user_instructions: _notes,
      ask_user_history: askUserHistory = [],
      chat_turns: chat = [],
      task_steers: taskSteers = [],
      conversions = [],
      reopenings = [],
      mode_transitions: modeTransitions = [],
      ...summary
    } = detail;
    set((s) => {
      // Notifications can arrive while the backend prepares the response. Keep
      // the newer saved state and the newer worker status.
      const listed = Object.values(s.conversations).flat().find((c) => c.id === id);
      let current = newerSummary(s.views[id]?.summary, summary as Summary);
      withName(summary as Summary);
      // The list omits the panel history. Keep the complete detail response.
      current = withName(listed?.panel_status && !listed.panel ? current : newerSummary(listed, current));
      const canonicalLogs = mergeLogs(s.views[id]?.canonicalLogs ?? [], logs);
      return {
        views: {
          ...s.views,
          // The accepted logs do not depend on the timeline deduplication above.
          [id]: {
            summary: current,
            entries: recordChatModel(entries, current.last_chat_run),
            logs: loadedLogs(s.views[id]?.logs ?? [], detail.events, live, canonicalLogs),
            canonicalLogs,
            askUserHistory,
            chat,
            taskSteers,
            conversions,
            reopenings,
            modeTransitions,
            chatOutcomes: entries.reduce<ChatOutcomes>(recordPromotion, recordChatOutcome(s.views[id]?.chatOutcomes ?? {}, current)),
            loaded: !stillLoading,
          },
        },
        workers: { ...s.workers, [id]: newerWorker(s.workers[id], worker || IDLE) },
      };
    });
  },

  async probeProviders() {
    const providers = await call<ProbeResult[]>("providers.probe");
    set({ providers });
    return providers;
  },

  fetchProviderUsage() {
    return usageController.fetchAll();
  },

  fetchProviderUsageFor(provider, options) {
    const known = get().knownProviders;
    if (known.length > 0 && !known.includes(provider)) return Promise.resolve(null);
    return usageController.fetchOne(provider, options);
  },

  // Save the defaults for new conversations. Then read them again, also after an
  // error: the roles can be saved when the other values are not (two files).
  // If the read fails after a successful save, use the saved values.
  async savePreferences(values) {
    let saved = false;
    try {
      await call("defaults.save", values as Record<string, unknown>);
      saved = true;
    } finally {
      const defaults = await call<Defaults>("defaults.get").catch(() => null);
      if (defaults) set({ defaults });
      // The dialog saves only after it read the defaults, so they exist here.
      else if (saved) {
        set((s) => {
          if (!s.defaults) return {};
          const { speech: speechPatch, ...rest } = values;
          const nextSpeech = speechPatch
            ? {
                ...s.defaults.speech,
                provider: speechPatch.provider ?? s.defaults.speech.provider,
                endpoint: speechPatch.endpoint !== undefined ? speechPatch.endpoint : s.defaults.speech.endpoint,
                model:
                  (speechPatch.provider ?? s.defaults.speech.provider) === "azure_mai"
                    ? (speechPatch.model ?? s.defaults.speech.model)
                    : null,
                deployment:
                  (speechPatch.provider ?? s.defaults.speech.provider) === "azure_mai"
                    ? (speechPatch.deployment ?? s.defaults.speech.deployment ?? "")
                    : "",
                has_api_key: speechPatch.api_key !== undefined ? Boolean(speechPatch.api_key.trim()) : s.defaults.speech.has_api_key,
              }
            : s.defaults.speech;
          return { defaults: { ...s.defaults, ...rest, speech: nextSpeech } };
        });
      }
    }
  },

  openPreferences(section = "general") {
    set({ preferencesOpen: true, preferencesSection: section });
  },

  closePreferences() {
    set({ preferencesOpen: false, preferencesSection: null });
  },

  catalog(provider, workspace) {
    const key = `${provider}\n${workspace}`;
    return cachedPromise(
      () => get().catalogs,
      (update) => set((s) => ({ catalogs: update(s.catalogs) })),
      key,
      () => call<Catalog>("models.list", { provider, workspace }),
    );
  },

  effortOptions(provider, workspace, model) {
    const key = `${provider}\n${workspace}\n${model ?? ""}`;
    return cachedPromise(
      () => get().efforts,
      (update) => set((s) => ({ efforts: update(s.efforts) })),
      key,
      () => call<EffortOptions>("models.efforts", { provider, workspace, model }),
    );
  },

  setSidebarOpen(open) {
    try {
      localStorage.setItem("mash.sidebarOpen", String(open));
    } catch {
      // The setting is a convenience. It is not required.
    }
    set({ sidebarOpen: open });
  },

  setProjectExpanded(path, expanded) {
    const list = withExpandedProject(get().expandedProjects, path, expanded);
    if (list === get().expandedProjects) return;
    storeExpandedProjects(list);
    set({ expandedProjects: list });
  },
}));

const usageController = new UsageController(
  (update) => useStore.setState((s) => ({ providerUsage: update(s.providerUsage) })),
  (providers) => call<ProviderUsage[]>("providers.usage", providers ? { providers } : {}),
);

function projectName(path: string): string {
  return useStore.getState().projects.find((p) => p.path === path)?.name ?? path.split("/").filter(Boolean).pop() ?? path;
}

function setStart(id: string, start: StartState | null) {
  useStore.setState((s) => {
    const { [id]: _old, ...rest } = s.starts;
    return { starts: start ? { ...rest, [id]: start } : rest };
  });
}

// Write all drafts. `change` is the changed draft, or null for a retry. Return
// true when the write succeeded.
function persistDrafts(change: DraftChange | null): boolean {
  const { getState: get, setState: set } = useStore;
  const result = saveDrafts(draftStorage, get().drafts);
  const next = nextUnsaved(get().unsavedDrafts, change, result);
  if (next.started && !result.ok) {
    logMessage("warning", `Mash cannot save the new conversation drafts. They stay only until the app quits or reloads. ${result.error}`);
    set({ draftSaveError: result.error });
  }
  if (next.ended) {
    logMessage("info", "Mash saved the new conversation drafts again.");
    set({ draftSaveError: null });
  }
  if (next.unsaved !== get().unsavedDrafts) set({ unsavedDrafts: next.unsaved });
  // Try again later, also when the user makes no more changes.
  const waiting = Object.keys(next.unsaved).length > 0;
  if (waiting && !retryTimer) retryTimer = setInterval(() => persistDrafts(null), RETRY_MS);
  if (!waiting && retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
  return result.ok;
}

// Notifications from the backend.
onNotification((method, params) => {
  const { getState: get, setState: set } = useStore;
  if (method === "shared") {
    const { kind, id } = params as { kind: string; id: string };
    if (kind === "renamed") return applyRename(params as ConversationName);
    if (kind === "preferences") {
      call<Defaults>("defaults.get").then(defaults => set({defaults})).catch(() => get().setToast("Check preferences on the Mac."));
    } else {
      projectOrder.request(() => call<Project[]>("projects.list")).catch(() => get().setToast("Check the project list."));
      if (kind === "deleted") {
        if (get().selection?.conversation === id) get().select(null);
        get().forgetConversationOutputMode(id);
        set(s => {
          const views = {...s.views}, workers = {...s.workers};
          delete views[id];
          delete workers[id];
          const conversations = Object.fromEntries(Object.entries(s.conversations).map(([p, rows]) => [p, rows.filter(c => c.id !== id)]));
          return { views, workers, conversations };
        });
      }
    }
  } else if (method === "conversation") {
    const summary = withName(params as Summary);
    const workerBusy = Boolean(get().workers[summary.id]?.busy);
    syncComposerMode(summary.id, summary.chat, workerBusy, summary.chat_turn_count);
    // A conversation that switched modes: reload the saved transition and conversion records.
    const existingView = get().views[summary.id];
    if (existingView && existingView.summary.chat !== summary.chat) {
      get().openConversation(summary.id).catch(() => undefined);
    }
    set((s) => {
      const view = s.views[summary.id];
      return {
        conversations: { ...s.conversations, [summary.workspace]: upsertSummary(s.conversations[summary.workspace], summary) },
        views: view
          ? { ...s.views, [summary.id]: {
              ...view, summary: { ...view.summary, ...summary },
              entries: recordChatModel(view.entries, summary.last_chat_run),
              chatOutcomes: recordChatOutcome(view.chatOutcomes, summary),
            } }
          : s.views,
      };
    });
  } else if (method === "worker") {
    const { conversation, ...worker } = params as WorkerStatus & { conversation: string };
    const nextWorker = newerWorker(get().workers[conversation], worker);
    const knownSummary =
      get().views[conversation]?.summary ??
      Object.values(get().conversations)
        .flat()
        .find((c) => c.id === conversation);
    if (knownSummary) syncComposerMode(conversation, knownSummary.chat, nextWorker.busy, knownSummary.chat_turn_count);
    set((s) => ({ workers: { ...s.workers, [conversation]: newerWorker(s.workers[conversation], worker) } }));
  } else if (method === "event") {
    const { conversation, event } = params as { conversation: string; event: MashEvent };
    if (event.type === "steer") finishSteer(event.task_role ? taskDraftKey(conversation) : conversation, event.steer_id, true);
    if (event.type === "steer_status") {
      const restored = settleSteer(event.task_role ? taskDraftKey(conversation) : conversation, event.steer_id, event.status === "not_sent");
      if (event.status === "not_sent") {
        get().setToast(restored ? "Message not delivered. It is back in the box."
          : "Message not delivered. Select Restore to use it.");
      } else if (event.status === "unknown") {
        get().setToast("Delivery is unknown. Check the conversation before you send the message again.");
      }
    }
    const recent = backlog.get(conversation) || [];
    recent.push(event);
    if (recent.length > BACKLOG_LIMIT) recent.splice(0, recent.length - BACKLOG_LIMIT);
    backlog.set(conversation, recent);
    let worker = get().workers[conversation] || IDLE;
    if (event.type === "request") worker = { ...worker, pending_request: event as RequestEvent };
    if (event.type === "request_closed" && worker.pending_request?.id === event.id) worker = { ...worker, pending_request: null };
    if (event.type === "error") {
      const knownSummary =
        get().views[conversation]?.summary ??
        Object.values(get().conversations)
          .flat()
          .find((c) => c.id === conversation);
      if (knownSummary) failPendingChatDraft(conversation, knownSummary.chat, knownSummary.chat_turn_count);
    }
    set((s) => ({ workers: { ...s.workers, [conversation]: worker } }));
    const view = get().views[conversation];
    if (!view) return;
    // Stop can arrive after promotion was saved but before the next
    // turn's message events. Load the new placement for Restore.
    if (event.type === "steer_status" && !view.entries.some((e) =>
      e.type === "steer" && e.number === event.number && e.steer_id === event.steer_id)) {
      void get().openConversation(conversation).catch((e) => get().setToast(e.message));
    }
    let logs = view.logs;
    if (event.type === "log") {
      const number = turnOfPath(event.path) ?? view.summary.turn_number;
      if (!logs.some((log) => log.turn_number === number && log.role === event.role)) {
        logs = mergeLogs(logs, [{ turn_number: number, role: event.role, path: event.path, text: event.text }]);
      }
    }
    let modeTransitions = view.modeTransitions;
    if (event.type === "mode_change" && !modeTransitions.some((m) => m.number === event.number)) {
      modeTransitions = [
        ...modeTransitions,
        {
          number: event.number,
          kind: event.kind,
          time: new Date().toISOString(),
          after_turn_number: event.after_turn_number,
          after_chat_turn: event.after_chat_turn,
          previous_status: event.previous_status,
          reviews: event.reviews,
          max_reviews: event.max_reviews,
          resume_planned: event.resume_planned,
          text: event.text,
        },
      ];
    }
    set((s) => ({
      views: { ...s.views, [conversation]: {
        ...view, entries: applyEvent(view.entries, event), logs, modeTransitions,
        chatOutcomes: recordPromotion(view.chatOutcomes, event),
      } },
    }));
  }
});

// Another backend replaced the one that this window knew: a restart in another
// browser tab (development bridge), or a new desktop backend generation. Its
// worker status versions start again, so forget the old statuses and load again.
// During a restart in this window, init() does this.
onBackendStarted(() => {
  if (restarting) return;
  usageController.reset();
  useStore.setState((s) => ({
    backendGeneration: s.backendGeneration + 1,
    views: {},
    workers: {},
    catalogs: {},
    efforts: {},
    knownProviders: [],
    backendError: null,
  }));
  useStore.getState().init();
});

onExit((info) => {
  const detail = info.stderr?.length ? `\n\n${info.stderr.slice(-6).join("\n")}` : "";
  usageController.reset();
  // The workers stopped with the backend.
  useStore.setState({ connected: false, workers: {}, knownProviders: [], backendError: `The mash backend stopped. Restart it to continue.${detail}` });
});
