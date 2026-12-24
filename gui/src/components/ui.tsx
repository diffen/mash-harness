import { createContext, useRef, type ComponentPropsWithRef, type ReactNode } from "react";
import { conversationTurnNumbers } from "../lib/merge";
import * as Dialog from "@radix-ui/react-dialog";
import { createLucideIcon, MessageSquare, MessagesSquare, Send, Square, X } from "lucide-react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { desktop, openExternalUrl, openLocalFile } from "../lib/backend";
import { formatLocalTarget, markdownUrlTransform, type LocalFileLink } from "../lib/links";
import { createMarkdownAnchor } from "../lib/markdownAnchor";
import type { ConversationMode, Role } from "../lib/types";
import { useStore } from "../store";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

export const TurnNumbers = createContext(conversationTurnNumbers([]));

export function ModelLabel({ provider, label, title }: { provider?: string | null; label: string; title?: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 align-middle" title={title}>
      {provider && <span aria-hidden className="panel-logo" data-provider={provider} />}
      <span className="truncate">{label}</span>
    </span>
  );
}

// Leave the top right corner open for the upstroke of the check.
const TaskCheckbox = createLucideIcon("task-checkbox", [
  ["path", { d: "M21 11v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11M7.5 11.8c1.4.5 2.8 2 3.6 4.2C13.8 10.7 18 6 22 3.5", key: "task" }],
]);
const modeIcons = { chat: MessageSquare, task: TaskCheckbox, brainstorm: MessagesSquare };

export function ModeIcon({ mode, size, color = "text-pass" }: {
  mode: ConversationMode;
  size: number;
  color?: string;
}) {
  const Icon = modeIcons[mode];
  return <Icon size={size} strokeWidth={2} absoluteStrokeWidth className={`shrink-0 ${color}`} aria-hidden />;
}

type Variant = "primary" | "quiet" | "danger" | "role";

export function Button({ variant = "quiet", className = "", ...props }: ComponentPropsWithRef<"button"> & { variant?: Variant }) {
  const styles: Record<Variant, string> = {
    primary: "bg-ink text-panel hover:opacity-90",
    quiet: "bg-panel text-ink border border-line hover:bg-sunk",
    danger: "bg-block text-white hover:opacity-90",
    role: "bg-(--role) text-(--on-role) hover:opacity-90",
  };
  return (
    <button
      {...props}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45 ${styles[variant]} ${className}`}
    />
  );
}

export function MessageActions({ children, onStop, stopLabel = "Stop", stopTitle, onSend, canSend }: {
  children?: ReactNode;
  onStop?: () => void;
  stopLabel?: string;
  stopTitle?: string;
  onSend?: () => void;
  canSend: boolean;
}) {
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
      {children}
      {onStop && (
        <Button onClick={onStop} title={stopTitle}>
          <Square size={12} fill="currentColor" /> {stopLabel}
        </Button>
      )}
      {onSend && (
        <Button variant="role" aria-label={onStop ? "Send mid-turn message" : "Send"} disabled={!canSend} onClick={onSend}>
          <Send size={13} /> Send
        </Button>
      )}
    </div>
  );
}

export function IconButton({ label, className = "", ...props }: ComponentPropsWithRef<"button"> & { label: string }) {
  return (
    <button
      {...props}
      aria-label={label}
      title={label}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-sunk hover:text-ink ${className}`}
    />
  );
}

export function Select({ className = "", ...props }: ComponentPropsWithRef<"select">) {
  return (
    <select
      {...props}
      className={`w-full min-w-0 rounded-md border border-line bg-panel px-2 py-1.5 text-[13px] text-ink disabled:opacity-50 ${className}`}
    />
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="text-[12px] text-faint">{hint}</span>}
    </label>
  );
}

export function Modal({ open, onOpenChange, onEscapeKeyDown, title, children, wide }: { open: boolean; onOpenChange: (v: boolean) => void; onEscapeKeyDown?: (event: KeyboardEvent) => void; title: string; children: ReactNode; wide?: boolean }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/30" />
        <Dialog.Content
          className={`fixed left-1/2 top-[12vh] max-h-[76vh] w-[calc(100vw-32px)] -translate-x-1/2 overflow-y-auto rounded-xl border border-line bg-panel p-5 shadow-xl ${wide ? "max-w-[720px]" : "max-w-[460px]"}`}
          aria-describedby={undefined}
          onEscapeKeyDown={onEscapeKeyDown}
        >
          <div className="mb-4 flex items-start justify-between gap-4">
            <Dialog.Title className="text-[16px] font-bold">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <IconButton label="Close">
                <X size={16} />
              </IconButton>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Md({ text, workspace, hideImages = false }: { text: string; workspace?: string; hideImages?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const handler = useStore((s) => s.defaults?.file_link_handler ?? "finder");
  const home = useStore((s) => s.home);
  const setToast = useStore((s) => s.setToast);

  const onExternal = (url: string) => {
    openExternalUrl(url).catch((e) => setToast((e as Error).message));
  };

  const onLocal = (link: LocalFileLink) => {
    if (!desktop || handler === "copy") {
      const full = formatLocalTarget(link);
      const shown = formatLocalTarget({ path: link.displayPath, line: link.line, column: link.column });
      navigator.clipboard
        .writeText(full)
        .then(
          () => setToast(`Copied path: ${shown}`),
          () => setToast("Cannot copy to the clipboard."),
        );
      return;
    }
    openLocalFile(link.path, handler, link.line, link.column)
      .then((res) => {
        if (res.fallback) setToast(res.fallback);
      })
      .catch((e) => setToast((e as Error).message));
  };

  const onFootnote = (targetId: string) => {
    const root = container.current;
    if (!root) return;
    // Match only within this Markdown block so footnotes never jump to app IDs or other turns.
    const match = Array.from(root.querySelectorAll<HTMLElement>("[id]")).find((el) => el.id === targetId);
    if (!match) return;
    const reduce = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    match.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
    if (match.tabIndex < 0 && !match.hasAttribute("tabindex")) match.tabIndex = -1;
    match.focus({ preventScroll: true });
  };

  const Anchor = createMarkdownAnchor({ workspace, home, handler, desktop, isMac: IS_MAC, onExternal, onLocal, onFootnote });

  return (
    <div ref={container} className="prose-mash">
      <Markdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url, key, node) => markdownUrlTransform(url, key, node, defaultUrlTransform)}
        components={{ a: Anchor, ...(hideImages ? { img: ({ alt }) => alt || null } : {}) }}
      >
        {text}
      </Markdown>
    </div>
  );
}

export function roleName(role: Role) {
  if (/^Agent[0-9]+$/.test(role)) return String(role);
  return role === "implementer" ? "Implementer" : "Reviewer";
}

export function RoleMark({ role, className = "" }: { role: Role; className?: string }) {
  return (
    <span className={`role-${role} inline-flex items-center gap-1.5 font-medium text-(--role) ${className}`}>
      <span className="inline-block h-2 w-2 rounded-full bg-(--role)" aria-hidden />
      {roleName(role)}
    </span>
  );
}

export function Toggle({ checked, onChange, label, disabled, tone = "warning" }: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  tone?: "warning" | "neutral";
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="inline-flex items-center gap-2 text-[13px] disabled:opacity-50"
    >
      <span className={`relative h-[18px] w-8 rounded-full transition-colors ${!checked ? "bg-line" : tone === "neutral" ? "bg-user" : "bg-wait"}`}>
        <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-[left] ${checked ? "left-[16px]" : "left-[2px]"}`} />
      </span>
      {label}
    </button>
  );
}
