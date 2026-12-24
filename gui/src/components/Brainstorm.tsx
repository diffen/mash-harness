import { useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import {
  beginPanelSend,
  finishPanelSend,
  panelDraft,
  panelDraftKey,
  sendingPanel,
  setComposerFiles,
  setComposerText,
  subscribeComposerText,
} from "../lib/composer";
import { ConversationHeader } from "./ConversationHeader";
import { CopyReply } from "./Timeline";
import { followHistory, observePinnedHistory, trackHistoryScroll, type HistoryPosition } from "../lib/timelineView";
import { AlertCircle, MessageSquare, StopCircle, X } from "lucide-react";
import { useStore } from "../store";
import { call } from "../lib/backend";
import { withAttachments, type StagedAttachment } from "../lib/attachments";
import type { PanelConfig, PanelState, Summary, WorkerStatus } from "../lib/types";
import { Button, Field, IconButton, Md, MessageActions, ModelLabel, Modal, Toggle } from "./ui";
import { panelModel, panelName, providerLabel } from "../lib/providers";
import { RolePicker } from "./RolePicker";
import { TaskDescription } from "./TaskDescription";
import { RequestPanel } from "./RequestPanel";

function RemoveAgent({ name, disabled, onClick }: { name: string; disabled?: boolean; onClick: () => void }) {
  return (
    <IconButton type="button" label={"Remove " + name} className="h-6 w-6 shrink-0" disabled={disabled} onClick={onClick}>
      <X size={14} className="text-block" />
    </IconButton>
  );
}

export function PanelSetup({
  value,
  workspace,
  change,
  disabled,
}: {
  value: PanelConfig;
  workspace: string;
  change: (v: PanelConfig) => void;
  disabled?: boolean;
}) {
  const { members } = value;
  const group = useId();
  function replace(i: number, patch: Partial<PanelConfig["members"][number]>) {
    change({ ...value, members: members.map((m, j) => (i === j ? { ...m, ...patch } : m)) });
  }
  return (
    <fieldset disabled={disabled} className="grid gap-3 py-2">
      {members.map((m, i) => (
        <RolePicker
          key={i}
          role="implementer"
          label={m.provider ? providerLabel(m) + " · @Agent" + (i + 1) : "Agent" + (i + 1)}
          labelAction={members.length > 2 && (
            <RemoveAgent
              name={"Agent" + (i + 1)}
              onClick={() => change({ ...value, members: members.filter((_, j) => i !== j) })}
            />
          )}
          value={m}
          workspace={workspace}
          disabled={disabled}
          onChange={(v) => replace(i, v)}
        >
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              disabled={!i}
              onClick={() => {
                const rows = members.slice();
                rows.splice(i - 1, 0, ...rows.splice(i, 1));
                change({ ...value, members: rows });
              }}
            >
              Move up
            </Button>
          </div>
        </RolePicker>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          onClick={() => change({ ...value, members: [...members, { provider: null, model: null, effort: null }] })}
        >
          + Add agent
        </Button>
      </div>
      <div className="grid justify-items-start gap-1 rounded-lg border border-line bg-panel p-3">
        <Toggle
          label="Independent initial response"
          tone="neutral"
          checked={value.independent ?? true}
          onChange={(independent) => change({ ...value, independent })}
        />
        <p className="text-[12px] text-muted">
          When enabled, agents give their first opinions simultaneously, without seeing each other’s answers.
          This helps prevent groupthink. Subsequent rounds proceed normally (turn-by-turn).
        </p>
      </div>
      <div className="grid gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="flex gap-3">
          <Field label="Discussion rounds">
            <input
              className="w-24 rounded-md border border-line px-2 py-1.5 text-[13px]"
              type="number"
              min={0}
              max={10000}
              value={value.rounds}
              onChange={(e) => change({ ...value, rounds: Number(e.target.value) })}
            />
          </Field>
          {value.rounds === 0 && (
            <Field label="Round limit">
              <input
                className="w-24 rounded-md border border-line px-2 py-1.5 text-[13px]"
                type="number"
                min={1}
                max={10000}
                value={value.limit ?? 10}
                onChange={(e) => change({ ...value, limit: Number(e.target.value) })}
              />
            </Field>
          )}
        </div>
        <p className="text-[12px] text-muted">
          Each agent gets one turn per round to reply or pass. Enter 0 to continue until everyone passes
          or the round limit is reached.{" "}
          <strong>Up to {(value.rounds || value.limit || 10) * members.length} turns</strong> before your next message.
        </p>
      </div>
      <fieldset className="min-w-0 rounded-lg border border-line bg-panel p-3">
        <legend className="float-left mb-2 w-full font-bold">Agent response length per turn</legend>
        <div className="clear-both grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-2">
          {[
            ["brief", "Brief", "50–100 words"],
            ["normal", "Normal", "100–250 words"],
            ["detailed", "Detailed", "As much detail as needed"],
          ].map(([length, label, hint]) => (
            <label
              key={length}
              className="flex cursor-pointer items-start gap-2 rounded-md border border-line px-3 py-2 hover:bg-sunk has-checked:border-impl has-checked:bg-impl-soft has-checked:text-impl"
            >
              <input
                className="mt-0.5 size-4 shrink-0 accent-impl"
                type="radio"
                name={group}
                value={length}
                checked={(value.length ?? "normal") === length}
                onChange={() => change({ ...value, length })}
              />
              <span className="font-medium">{label}<small className="block text-muted">{hint}</small></span>
            </label>
          ))}
        </div>
      </fieldset>
    </fieldset>
  );
}

const active = ["working", "queued", "waiting"];
const states: Record<string, string> = {
  working: "Working",
  waiting: "Waiting for you",
  ready: "Finished",
  queued: "Queued",
  failed: "Failed",
  stopped: "Stopped",
};
const color = (name: string) =>
  name.startsWith("Agent")
    ? ["panel-violet", "panel-cyan", "panel-slate"][(Number(name.slice(5)) - 1) % 3]
    : "text-user";

function agentLabel(panel: PanelState, name: string, turnModel?: string) {
  return name + " · " + (panelModel(panel, name, turnModel) || "Default");
}

function Speaker({ panel, name, compact, model }: { panel: PanelState; name: string; compact?: boolean; model?: string }) {
  const provider = panel.members[name]?.choice?.provider;
  const fullName = panelName(panel, name, model);
  return <ModelLabel provider={provider} title={provider ? fullName : undefined}
    label={compact ? agentLabel(panel, name, model) : fullName} />;
}

export function Strip({ panel: p }: { panel: PanelState }) {
  const strip = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = strip.current!;
    if (follow.current) el.scrollLeft = el.scrollWidth;
  }, [p.revision]);
  const items = p.entries
    .filter((e) => e.kind === "message" || (e.kind === "answer" && e.text !== "Interrupted"))
    .map((e) => ({
      id: e.id,
      label: "",
      model: undefined as string | undefined,
      name: "User",
      title: "You · " + (e.kind === "answer" ? content(e.text) : e.text).slice(0, 80),
      target: "entry" + e.id,
      live: false,
      round: 0,
    }));
  const firstByTurn = new Map([...p.entries].reverse().map((e) => [e.turn, e]));
  for (const [index, t] of p.turns.entries()) {
    const first = firstByTurn.get(t.id);
    const reply = typeof t.opening_reply === "string";
    const live = !!states[t.state] && t.opening_reply === undefined;
    if (!first && !live && !reply) continue;
    const status = live ? states[t.state] : reply || t.state === "reply" ? "" : "Q&A";
    items.push({
      id: t.id,
      round: t.round,
      name: t.name,
      label: status,
      model: t.resolved_model,
      title: `Round ${t.round}, turn ${index + 1}, ${panelName(p, t.name, t.resolved_model)}, ${status || "contribution"}${t.targets ? ", direct call" : ""}`,
      live,
      target: t.state === "waiting" ? "panel-request" : live ? "live" + t.id : "entry" + (first?.id ?? t.id),
    });
  }
  const scroll = (by: number) => strip.current?.scrollBy({ left: by * strip.current.clientWidth * 0.8 });
  let lastRound = 0;
  return (
    <div className="flex items-center gap-2">
      <button aria-label="Earlier turns" onClick={() => scroll(-1)}>
        ‹
      </button>
      <div
        ref={strip}
        className="flex min-w-0 flex-1 gap-2 items-center overflow-x-auto p-1 whitespace-nowrap"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
        onScroll={({ currentTarget: e }) => {
          follow.current = e.scrollWidth - e.scrollLeft - e.clientWidth < 4;
        }}
      >
        {items
          .sort((a, b) => a.id - b.id)
          .map((x, i) => {
            const newRound = x.round && lastRound !== x.round;
            if (x.round) lastRound = x.round;
            return (
              <div key={x.id} className="flex items-center gap-2">
                {i > 0 && <span className="w-3 h-px bg-line" />}
                {!!newRound && <small>Round {x.round}</small>}
                <button
                  title={x.title}
                  aria-label={x.title}
                  disabled={!x.target}
                  className={"panel-pill " + color(x.name) + (x.live ? " live" : "")}
                  onClick={() => {
                    const el = document.getElementById(x.target);
                    el?.scrollIntoView({ block: "nearest" });
                    el?.focus({ preventScroll: true });
                  }}
                >
                  {x.name === "User" && <MessageSquare size={13} />}
                  {x.label.endsWith("Failed") && <AlertCircle size={13} />}
                  {x.label.endsWith("Stopped") && <StopCircle size={13} />}
                  {x.name === "User" ? "You" : <Speaker panel={p} name={x.name} model={x.model} compact />}
                  {x.label && " · " + x.label}
                </button>
              </div>
            );
          })}
        {p.next && <span className="rounded-full border border-line px-3 py-1 text-muted text-xs">Next <Speaker panel={p} name={p.next} compact /></span>}
      </div>
      <button aria-label="Later turns" onClick={() => scroll(1)}>
        ›
      </button>
    </div>
  );
}

function content(text: string) {
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value))
      return value
        .map((v) =>
          v?.text
            ? v.text + (v.options?.length ? " (" + v.options.join(", ") + ")" : "")
            : typeof v === "string"
              ? v
              : JSON.stringify(v),
        )
        .join("\n");
  } catch {
    /* Plain text */
  }
  return text;
}

export function PanelComposer({
  summary: s,
  names,
  control,
}: {
  summary: Summary;
  names: string[];
  control: (action: string, extra?: Record<string, unknown>) => Promise<void>;
}) {
  const p = s.panel!;
  const toast = useStore((state) => state.setToast);
  const key = panelDraftKey(s.id);
  const [, refresh] = useReducer((x: number) => x + 1, 0);
  useLayoutEffect(() => subscribeComposerText(key, () => refresh()), [key]);
  const { text, files } = panelDraft(s.id);
  const sending = sendingPanel(s.id);
  const [adding, setAdding] = useState(false);
  const [rounds, setRounds] = useState(String(p.rounds));
  const count = Number(rounds);
  const valid = rounds !== "" && Number.isInteger(count) && count >= 0 && count <= 10000;
  const live = p.phase === "running";
  const disabled = sending || adding || (live ? !text.trim() && !files.length : !valid || !!p.preview);

  async function send() {
    if (disabled) return;
    if (!beginPanelSend(s.id)) return;
    let accepted = false;
    try {
      let body = text;
      if (files.length) {
        const { attachments } = await call<{ attachments: StagedAttachment[] }>("attachments.stage", {
          workspace: s.workspace,
          items: files.map((path) => ({ path })),
        });
        body = withAttachments(text, attachments);
      }
      if (live) await control("broadcast", { text: body });
      else await control("discuss", { rounds: count, text: body });
      accepted = true;
    } catch (e) {
      toast((e as Error).message);
    } finally {
      finishPanelSend(s.id, accepted);
    }
  }

  return (
    <footer className="bg-panel border-t border-line [--role:var(--user)]">
      <div className="mx-auto flex max-w-[900px] flex-col gap-2 px-8 py-3">
        <TaskDescription
          workspace={s.workspace}
          label={live ? "Message to everyone" : "Optional message to the panel"}
          placeholder={live ? "Message everyone in this discussion…" : "Add a message for the panel (optional). Type @ to reference an agent or file."}
          agents={names.map(name => ({
            name, provider: p.members[name].choice.provider, label: providerLabel(p.members[name].choice),
          }))}
          value={text}
          onChange={(value) => setComposerText(key, value)}
          readOnly={sending}
          onStart={send}
          enterSends={!!text.trim() || !!files.length}
          variant="compact"
          attachments={files}
          onAttachmentsChange={(paths) => setComposerFiles(key, paths)}
          onAddingChange={setAdding}
        />
        <div className="flex flex-wrap items-center gap-3">
          {live ? (
            <MessageActions
              onStop={() => control("stop_discussion").catch((e) => toast(e.message))}
              stopTitle="Stop all agents and end this discussion run"
              onSend={send}
              canSend={!disabled}
            />
          ) : (
            <>
              <label className="flex items-center gap-2">
                Discussion rounds
                <input
                  type="number"
                  className="w-20 rounded-md border border-line px-2 py-1"
                  min={0}
                  max={10000}
                  value={rounds}
                  aria-invalid={!valid}
                  disabled={sending}
                  onChange={(e) => setRounds(e.target.value)}
                />
              </label>
              <span className="text-xs text-muted">
                {valid ? `0 = until everyone passes (max ${p.limit} rounds)` : "Enter a whole number from 0 to 10000."}
              </span>
              <Button className="ml-auto" variant="primary" disabled={disabled} onClick={send}>
                Continue discussion
              </Button>
            </>
          )}
        </div>
      </div>
    </footer>
  );
}

function liveLabel(panel: PanelState, live: PanelState["turns"]) {
  const waiting = live.find((t) => t.state === "waiting");
  if (waiting) return agentLabel(panel, waiting.name) + " waiting for you";
  if (live.length > 1) return live.length + " agents working";
  return agentLabel(panel, live[0].name) + " working";
}

export function PanelHistory({ panel: p, workspace }: { panel: PanelState; workspace: string }) {
  const pendingLabel = p.phase !== "idle" ? " · Queued"
    : Object.values(p.members).some((m) => m.status === "included")
      ? " · Agents get this when you continue." : " · No active agents.";
  // Older runs only have the turn start and any questions and answers.
  const lastByTurn = new Map(p.entries.map((e) => [e.turn, e.id]));
  const models = new Map(p.turns.map((t) => [t.id, t.resolved_model]));
  const rows = [
    ...p.entries.map((entry) => ({ at: entry.id, entry })),
    ...p.turns.filter((t) => t.state === "pass").map((t) => ({
      at: t.pass_after ?? lastByTurn.get(t.id) ?? t.id,
      pass: t,
    })),
  ];
  rows.sort((a, b) => a.at - b.at);
  for (const t of p.turns) {
    if (t.opening_reply === undefined) continue;
    rows.push(t.opening_reply === null ? { at: t.id, pass: t } : {
      at: t.id, entry: { id: t.id, turn: t.id, name: t.name, kind: "reply", text: t.opening_reply },
    });
  }
  return rows.map((row) => {
    if ("pass" in row) {
      return (
        <div key={row.pass.id} className="flex items-center gap-1.5 text-xs text-muted">
          <Speaker panel={p} name={row.pass.name} model={row.pass.resolved_model} /> · PASS
        </div>
      );
    }
    const e = row.entry;
    return (
      <article
        tabIndex={-1}
        key={e.kind === "reply" ? e.turn ?? e.id : e.id}
        id={"entry" + e.id}
        className={e.name === "User" ? "ml-auto w-fit max-w-[90%] rounded-xl bg-user-soft p-3" : "break-words"}
      >
        <strong className={color(e.name)}><Speaker panel={p} name={e.name} model={e.turn == null ? undefined : models.get(e.turn)} /></strong>
        {e.kind === "message" && (
          <small className="ml-2 text-muted">
            #{e.id} {e.targets?.length ? "to " + e.targets.map((n) => panelName(p, n)).join(", ") : ""}
            {e.delivery === "applied"
              ? " · Delivered during turn"
              : !e.in_turn && e.delivery && e.delivery !== "delivered" ? pendingLabel : ""}
            {e.cancelled?.length ? " · Cancelled for " + e.cancelled.map((n) => panelName(p, n)).join(", ") : ""}
          </small>
        )}
        {e.kind === "reply" ? (
          <>
            <Md text={e.text} workspace={workspace} />
            <div className="mt-1 flex items-center gap-3"><CopyReply text={e.text} /></div>
          </>
        ) : (
          <div className="whitespace-pre-wrap">
            {e.kind === "question" || e.kind === "answer"
              ? content(e.text)
              : e.kind === "membership"
                ? e.text.replace(/^Agent\d+\b/, (name) => panelName(p, name))
                : e.text}
          </div>
        )}
      </article>
    );
  });
}

function RemovalDialog({
  panel,
  last,
  control,
}: {
  panel: PanelState;
  last: boolean;
  control: (action: string, extra: Record<string, unknown>) => Promise<void>;
}) {
  const { member, id, lost, messages, held } = panel.preview!;
  const turn = panel.turns.find((t) => t.name === member && active.includes(t.state));
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(action: "stop" | "cancel" | "remove") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await control(action, action === "stop" ? { member, attempt: turn!.attempt } : { member, preview: id });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Leave the question and permission forms accessible while this turn finishes.
  if (turn && waiting) {
    return <Button onClick={() => setWaiting(false)}>Review removal of {member}</Button>;
  }
  return (
    <Modal open title={`Remove ${member}?`} onOpenChange={(open) => { if (!open) void submit("cancel"); }}>
      <div className="space-y-3 text-[13px]">
        <div className="flex font-semibold"><Speaker panel={panel} name={member} /></div>
        <p>Removal is permanent for this brainstorm. Earlier replies, questions and answers stay in the discussion.</p>
        {lost > 0 && <p>Pending turns to cancel: {lost}</p>}
        {messages.length > 0 && <p>Affected messages: {messages.map((n) => "#" + n).join(", ")}</p>}
        {held && <p>The completed opening reply will stay in the discussion.</p>}
        {last && <p className="font-semibold text-block">This is the last active agent. The discussion will become read-only.</p>}
        {turn && <p>Wait for this turn to finish or stop it before you confirm removal. Stopping the turn pauses the discussion.</p>}
        {error && <p role="alert" className="text-block">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button disabled={busy} onClick={() => submit("cancel")}>Cancel</Button>
          {turn ? (
            <>
              <Button disabled={busy} onClick={() => setWaiting(true)}>Wait for turn</Button>
              <Button disabled={busy} variant="danger" onClick={() => submit("stop")}>Stop this turn</Button>
            </>
          ) : (
            <Button disabled={busy} variant="danger" onClick={() => submit("remove")}>Remove {member}</Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function Brainstorm({
  summary: s,
  worker: w,
  onDelete,
}: {
  summary: Summary;
  worker: WorkerStatus;
  onDelete: () => void;
}) {
  const p = s.panel!;

  const pane = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const position = useRef<HistoryPosition>({ pinned: true });
  const toast = useStore((state) => state.setToast);
  useLayoutEffect(() => {
    if (pane.current) return observePinnedHistory(pane.current, position.current, history.current);
  }, []);
  useLayoutEffect(() => {
    if (pane.current) followHistory(pane.current, position.current);
  }, [p.revision, w.pending_request]);
  async function control(action: string, extra: Record<string, unknown> = {}) {
    await call("conversation.brainstorm_control", {
      id: s.id,
      control: {
        action,
        operation: crypto.randomUUID(),
        run: p.run,
        revision: p.revision,
        ...extra,
      },
    });
  }
  const act = (action: string, extra?: Record<string, unknown>) =>
    control(action, extra).catch((e) => toast(e.message));
  const names = Object.keys(p.members).filter((n) => p.members[n].status === "included");

  const live = p.turns.filter((t) => active.includes(t.state));

  return (
    <section className="isolate flex h-full min-w-0 flex-col text-sm">
      <ConversationHeader
        summary={s}
        pane={pane}
        busy={w.busy}
        onDelete={onDelete}
        models={Object.entries(p.members).map(([name, m]) => m.status !== "removed" && (
          <div key={name} className="flex min-w-0 items-center gap-2 rounded-md bg-sunk px-2.5 py-1 text-[13px]">
            <span className={color(name) + " flex min-w-0 font-medium"}><Speaker panel={p} name={name} compact /></span>
            {m.status !== "included" && <span className="text-xs text-muted">Inactive</span>}
            <RemoveAgent
              name={panelName(p, name)}
              disabled={!!p.preview}
              onClick={() => act("preview", { member: name })}
            />
          </div>
        ))}
        yoloDisabled={!!p.preview}
        onYoloChange={(enabled) => act("yolo", { enabled })}
      >
        {p.preview && (
          <RemovalDialog
            key={p.preview.id}
            panel={p}
            last={names.length === 1 && names[0] === p.preview.member}
            control={control}
          />
        )}
        <Strip panel={p} />
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
          <span>Brainstorm · {names.length} {names.length === 1 ? "agent" : "agents"}</span>
          {live.length > 0 && <span className="font-medium text-ink">{liveLabel(p, live)}</span>}
          {p.reason.replace(/^Agent\d+\b/, (name) => agentLabel(p, name)) || "Round " + p.round} · {p.remaining} {p.remaining === 1 ? "turn" : "turns"} left{" "}
          {p.opening && " · Agents are answering independently. New messages wait until the first round ends."}
          {p.phase === "running" && <Button onClick={() => act("pause")}>Pause</Button>}
          {p.phase === "paused" && <Button onClick={() => act("stop_discussion")}>Stop discussion</Button>}
          {p.phase === "paused" && !w.busy && !p.preview && !p.turns.some((t) => !!t.error) && (
            <Button onClick={() => act("continue")}>Resume</Button>
          )}
          {p.opening && !w.busy && <Button onClick={() => act("publish")}>Skip unfinished opening turns</Button>}
        </div>
      </ConversationHeader>
      <div
        ref={pane}
        onScroll={(e) => trackHistoryScroll(e.currentTarget, position.current)}
        className="flex-1 overflow-auto"
      >
        <div ref={history} className="mx-auto max-w-[900px] space-y-5 px-8 py-6">
          <PanelHistory panel={p} workspace={s.workspace} />
          {p.turns
            .filter((t) => t.notice)
            .map((t) => (
              <p key={"notice" + t.id}>{t.notice}</p>
            ))}
          {p.turns
            .filter((t) => states[t.state] && t.opening_reply === undefined)
            .map((t) => (
              <div key={t.id} id={"live" + t.id} tabIndex={-1}>
                <b className={color(t.name)}><Speaker panel={p} name={t.name} /></b> · {t.error || states[t.state]}
                {active.includes(t.state) && (
                  <Button className="ml-2" onClick={() => act("stop", { member: t.name, attempt: t.attempt })}>
                    Stop this turn
                  </Button>
                )}
                {w.panel_activity?.[t.attempt] && <p className="text-muted">{w.panel_activity[t.attempt]}</p>}
                {t.error && !w.busy && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button onClick={() => act("retry", { member: t.name })}>Retry</Button>
                    <Button onClick={() => act("skip", { member: t.name })}>Skip turn</Button>
                  </div>
                )}
              </div>
            ))}
        </div>
      </div>
      {w.pending_request && (
        <div
          style={{ "--role": "var(--member)", "--role-soft": "var(--sunk)" } as React.CSSProperties}
          id="panel-request"
          tabIndex={-1}
          className={
            color("role" in w.pending_request ? w.pending_request.role : "Agent1") + " max-h-[40vh] overflow-auto"
          }
        >
          <RequestPanel
            findingsControl={null}
            conversation={s.id}
            request={w.pending_request}
            speaker={"role" in w.pending_request ? panelName(p, w.pending_request.role) : undefined}
          />
        </div>
      )}
      {!names.length && (
        <p className="p-4">
          No active agents remain. This discussion is read-only.
        </p>
      )}
      {!!names.length && (p.phase === "running" || (p.phase === "idle" && !w.busy)) && (
        <PanelComposer key={s.id} summary={s} names={names} control={control} />
      )}
    </section>
  );
}
