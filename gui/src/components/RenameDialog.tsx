import { useState } from "react";
import { Pencil } from "lucide-react";
import { call } from "../lib/backend";
import { taskLabel } from "../lib/attachments";
import type { ConversationName, Summary } from "../lib/types";
import { applyRename, useStore } from "../store";
import { Button, IconButton, Modal } from "./ui";

export function RenameButton({ summary, menuClass, onOpen }: {
  summary: Summary;
  menuClass?: string;
  onOpen?: () => void;
}) {
  const enabled = useStore((s) => s.connected && s.canRename);
  if (!enabled) return null;
  const open = () => {
    onOpen?.();
    useStore.setState({ renameTarget: summary });
  };
  if (menuClass) return (
    <button className={menuClass} onMouseDown={(e) => e.preventDefault()} onClick={open}>
      <Pencil size={14} /> Rename
    </button>
  );
  return <IconButton label="Rename conversation" onClick={open}><Pencil size={15} /></IconButton>;
}

// Keep the editor mounted when its menu closes or a search result disappears.
export function RenameDialog() {
  const target = useStore((s) => s.renameTarget);
  return target && <Editor key={target.id} target={target} />;
}

function Editor({ target }: { target: Summary }) {
  const [value, setValue] = useState(target.name ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const close = () => useStore.setState({ renameTarget: null });
  const save = async (name: string | null) => {
    if (saving) return;
    if (name && /[\p{Bidi_Control}\u200b\u2060\ufeff]/u.test(name)) {
      setError("Remove invisible controls from the conversation name.");
      return;
    }
    name = name?.trim() || null;
    if (name && (Array.from(name).length > 200 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name))) {
      setError("Use one line of up to 200 characters without control characters.");
      return;
    }
    setSaving(true);
    try {
      applyRename(await call<ConversationName>("conversation.rename", { id: target.id, name }));
      close();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };
  return (
    <Modal open title="Rename conversation" onOpenChange={(open) => { if (!open && !saving) close(); }}>
      <form onSubmit={(e) => { e.preventDefault(); void save(value); }}>
        <label className="block text-[13px]">
          Name
          <input
            className="mt-1 w-full rounded-md border border-line bg-sunk px-3 py-2"
            placeholder={taskLabel(target.task).slice(0, 120)}
            value={value}
            disabled={saving}
            onChange={(e) => { setValue(e.target.value); setError(""); }}
            onPaste={(e) => {
              if (/[\r\n]/.test(e.clipboardData.getData("text"))) {
                e.preventDefault();
                setError("Use one line for the conversation name.");
              }
            }}
          />
        </label>
        <p className="mt-2 text-[12px] text-muted">Use up to 200 characters. Leave blank to show the original title.</p>
        {error && <p role="alert" className="mt-2 text-[13px] text-block">{error}</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {target.name && <Button type="button" className="mr-auto" disabled={saving} onClick={() => save(null)}>Use original title</Button>}
          <Button type="button" disabled={saving} onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={saving}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}
