import { PhoneAccess, openPhone } from "./components/PhoneAccess";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FolderPlus, X } from "lucide-react";
import { useStore, searchTasksSelection } from "./store";
import { listenForMacClicks } from "./notifications";
import { TOAST_ID } from "./focus";
import { RenameDialog } from "./components/RenameDialog";
import { Sidebar } from "./components/Sidebar";
import { NewTask } from "./components/NewTask";
import { SearchTasks } from "./components/SearchTasks";
import { ConversationView } from "./components/ConversationView";
import { ProvidersDialog } from "./components/ProvidersDialog";
import { LogsDialog } from "./components/LogsDialog";
import { IS_MAC, PreferencesDialog } from "./components/PreferencesDialog";
import { desktop, onMenu, reportError } from "./lib/backend";
import { isPreferencesShortcut } from "./lib/preferences";
import { isSearchShortcut } from "./lib/taskSearch";
import { Button, IconButton } from "./components/ui";

const TOAST_MS = 7000;

// The toast closes 7 seconds after it opens. It does not close while the
// pointer is on it or the focus is in it. Then it closes 7 seconds after the
// pointer and the focus leave it.
function Toast() {
  const toast = useStore((s) => s.toast);
  const closeToast = useStore((s) => s.closeToast);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const action = useRef<HTMLButtonElement>(null);
  const paused = hover || focus;
  const id = toast?.id;
  const focusAction = !!toast?.focusAction;

  // A new toast can use the same element. Read the pointer and focus state again.
  useLayoutEffect(() => {
    const element = document.getElementById(TOAST_ID);
    setHover(!!element?.matches(":hover"));
    setFocus(!!element?.contains(document.activeElement));
  }, [id]);

  useEffect(() => {
    if (focusAction) action.current?.focus();
  }, [id, focusAction]);

  useEffect(() => {
    if (id === undefined || paused) return;
    const t = setTimeout(closeToast, TOAST_MS);
    return () => clearTimeout(t);
  }, [id, paused, closeToast]);

  if (!toast) return null;
  return (
    <div
      id={TOAST_ID}
      role="status"
      className="fixed bottom-5 left-1/2 z-50 flex max-w-[560px] -translate-x-1/2 items-start gap-3 rounded-lg bg-ink px-4 py-3 text-[13px] text-panel shadow-lg"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          closeToast();
        }
      }}
    >
      <span className="whitespace-pre-wrap">{toast.text}</span>
      {toast.action && (
        <button
          ref={action}
          type="button"
          aria-label={toast.action.ariaLabel}
          className="-my-0.5 shrink-0 rounded-md px-2 py-0.5 font-medium text-panel underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-panel"
          onClick={toast.action.run}
        >
          {toast.action.label}
        </button>
      )}
      <IconButton label="Dismiss" className="h-5 w-5 shrink-0 text-panel/70 hover:bg-transparent hover:text-panel" onClick={closeToast}>
        <X size={14} />
      </IconButton>
    </div>
  );
}

function useWaitingTitle() {
  const waiting = useStore((s) => Object.values(s.workers).filter((w) => w.pending_request).length);
  useEffect(() => {
    document.title = waiting ? `(${waiting}) mash` : "mash";
  }, [waiting]);
}

export default function App() {
  const init = useStore((s) => s.init);
  const restart = useStore((s) => s.restart);
  const connected = useStore((s) => s.connected);
  const backendError = useStore((s) => s.backendError);
  const projects = useStore((s) => s.projects);
  const selection = useStore((s) => s.selection);
  const preferencesOpen = useStore((s) => s.preferencesOpen);
  const preferencesSection = useStore((s) => s.preferencesSection);
  const openPreferences = useStore((s) => s.openPreferences);
  const closePreferences = useStore((s) => s.closePreferences);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  useWaitingTitle();

  useEffect(() => {
    void init().then(listenForMacClicks);
  }, [init]);

  // Edit > Preferences in the desktop menu, and its shortcut. The webview can
  // also get the key, so both open the dialog. Opening it again has no effect.
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    onMenu("preferences", () => openPreferences("general")).then(
      (remove) => (live ? (unlisten = remove) : remove()),
      (e) => reportError(e, "Cannot listen for the Preferences menu item."),
    );
    const onKey = (e: KeyboardEvent) => {
      if (isPreferencesShortcut(e, IS_MAC)) {
        e.preventDefault();
        openPreferences("general");
      } else if (isSearchShortcut(e, IS_MAC)) {
        const s = useStore.getState();
        const target = s.selection?.project ?? s.projects[0]?.path;
        if (target) {
          e.preventDefault();
          s.select(searchTasksSelection(target));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      live = false;
      unlisten?.();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const project = projects.find((p) => p.path === selection?.project);
  let main;
  if (!connected) {
    main = (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
        {backendError ? (
          <>
            <p className="max-w-[70ch] whitespace-pre-wrap text-block">{backendError}</p>
            <div className="flex gap-2">
              <Button variant="primary" onClick={restart}>
                Restart the backend
              </Button>
              {desktop && <Button onClick={() => setLogsOpen(true)}>Show logs</Button>}
            </div>
          </>
        ) : (
          <p className="text-muted">Starting mash...</p>
        )}
      </div>
    );
  } else if (selection?.conversation) {
    main = <ConversationView key={selection.conversation} id={selection.conversation} />;
  } else if (project && selection?.view === "search") {
    main = <SearchTasks key={project.path} project={project} />;
  } else if (project && selection?.draft) {
    main = <NewTask key={selection.draft} project={project} draftId={selection.draft} />;
  } else {
    main = (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
        {desktop && <Button onClick={openPhone}>Use mash on your phone</Button>}
        <FolderPlus size={28} className="text-faint" />
        <h1 className="text-[18px] font-bold">Add a project folder to start</h1>
        <p className="max-w-[52ch] text-muted">
          Each task runs in one project folder. One agent implements the task, and one agent reviews the result, until the reviewer reports no blocking issue.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full">
      <RenameDialog />
      <Sidebar onPreferences={() => openPreferences("general")} onProviders={() => setProvidersOpen(true)} onLogs={() => setLogsOpen(true)} />
      <main className="min-w-0 flex-1 bg-base">{main}</main>
      <PreferencesDialog
        open={preferencesOpen}
        onOpenChange={(v) => (v ? openPreferences("general") : closePreferences())}
        initialSection={preferencesSection}
      />
      <ProvidersDialog open={providersOpen} onOpenChange={setProvidersOpen} />
      <LogsDialog open={logsOpen} onOpenChange={setLogsOpen} />
      {desktop && <PhoneAccess />}
      <Toast />
    </div>
  );
}
