import { PanelSetup } from "./Brainstorm";
import { providerLabel } from "../lib/providers";
import { RenameButton } from "./RenameDialog";
import { useEffect, useRef, useState } from "react";
import { CircleCheck, Play, TriangleAlert } from "lucide-react";
import { useStore } from "../store";
import { canStart, clip, draftTitle, formValues, isBlank, isChat, reviewLimitFromInput, timeOf, type DraftPatch } from "../lib/drafts";
import { ROLES, type Project, type RoleChoice, type Summary } from "../lib/types";
import { taskLabel } from "../lib/attachments";
import { focusIfLost, focusSoon } from "../focus";
import { RolePicker } from "./RolePicker";
import { TaskDescription, type TaskDescriptionHandle } from "./TaskDescription";
import { UsageSummary } from "./UsageSummary";
import { Button, Field, ModeIcon, Toggle, roleName } from "./ui";

// Fetches and shows usage for one selected provider without blocking the form.
// Depends only on `provider`, so model or effort changes do not trigger a refresh.
function RoleUsage({ provider }: { provider: string }) {
  const connected = useStore((s) => s.connected);
  const backendGeneration = useStore((s) => s.backendGeneration);
  const known = useStore((s) => s.knownProviders.includes(provider));
  const usage = useStore((s) => s.providerUsage.byProvider[provider]);
  const loading = useStore((s) => !!s.providerUsage.loading[provider]);
  const error = useStore((s) => s.providerUsage.errors[provider]);
  const fetchUsageFor = useStore((s) => s.fetchProviderUsageFor);

  useEffect(() => {
    if (!connected || !known) return;
    fetchUsageFor(provider).catch(() => undefined);
  }, [connected, backendGeneration, provider, known, fetchUsageFor]);

  if (!known) return null;
  return (
    <UsageSummary
      provider={provider}
      usage={usage}
      loading={loading}
      error={error}
      compact
      showPlan
      onRefresh={() => {
        fetchUsageFor(provider, { force: true }).catch(() => undefined);
      }}
    />
  );
}

function choiceText(choice: RoleChoice | null) {
  if (choice === null) return "none";
  return [choice.provider ?? "no provider", choice.model ?? "default model", choice.effort ? `${choice.effort} effort` : null].filter(Boolean).join(" ");
}

function PossibleMatch({ summary, onOpen }: { summary: Summary; onOpen: () => void }) {
  const time = new Date(timeOf(summary.created_at)).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
  const roles = summary.panel_status
    ? "Brainstorm"
    : ROLES.map((r) => `${roleName(r)}: ${choiceText(summary.roles[r])}`).join(" · ");
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="min-w-0 flex-1">
        {summary.name && <strong className="break-all">{summary.name} · </strong>}"
        {clip(draftTitle(taskLabel(summary.task)), 60)}" · {roles} ·{" "}
        {summary.panel_status
          ? summary.panel_status.reason
          : summary.max_reviews === null
            ? "chat"
            : `review limit ${summary.max_reviews}`}{" "}
        · {time}
      </span>
      <RenameButton summary={summary} />
      <Button onClick={onOpen}>Open conversation</Button>
    </li>
  );
}

const MODES = [
  { mode: "chat", title: "Chat", description: "with 1 agent" },
  { mode: "task", title: "Task", description: "1 implementer/1 reviewer" },
  { mode: "brainstorm", title: "Brainstorm", description: "2 or more agents" },
] as const;

// The form of one draft. `draftId` can name a draft that does not exist yet:
// the first change creates it.
export function NewTask({ project, draftId }: { project: Project; draftId: string }) {
  const defaults = useStore((s) => s.defaults);
  const draft = useStore((s) => s.drafts[draftId]);
  const start = useStore((s) => s.starts[draftId]);
  const unsaved = useStore((s) => !!s.unsavedDrafts[draftId]);
  const saveError = useStore((s) => s.draftSaveError);
  const conversations = useStore((s) => s.conversations[project.path]);
  const select = useStore((s) => s.select);
  const updateDraft = useStore((s) => s.updateDraft);
  const discardDraft = useStore((s) => s.discardDraft);
  const startTask = useStore((s) => s.startTask);
  const text = useRef<TaskDescriptionHandle>(null);
  // True while mash writes pasted files. Wait for these files before starting the conversation.
  const [adding, setAdding] = useState(false);

  const values = formValues(defaults, draft);
  const { task, roles, max_reviews: maxReviews, yolo } = values;
  const starting = start?.state === "starting";
  const update = (patch: DraftPatch) => updateDraft(draftId, project.path, patch);

  const ready = canStart(values) && !adding;
  // No reviewer: the conversation is a chat with the implementer only.
  const chat = isChat(values);

  const discard = (byKeyboard: boolean) => {
    discardDraft(draftId, () => focusIfLost(() => text.current?.focusEnd()), byKeyboard);
    // A mouse user does not see a focus in the toast. Then the toast closes on its timer.
    if (!byKeyboard) focusSoon(() => text.current?.focusEnd());
  };

  // The warning replaces the hint while a change is not saved.
  let warning: string | null = null;
  if (unsaved && !draft) warning = "Mash cannot save the discard. The old draft can come back after a reload.";
  else if (unsaved) warning = `Mash cannot save this draft. It stays only until you quit or reload the app. Copy the text to keep it.${saveError ? ` (${saveError})` : ""}`;
  const hint = draft
    ? "Draft saved. Mash keeps it until you start or discard it."
    : chat
      ? "Press Command-Enter to start the chat."
      : values.brainstorm ? "Press Command-Enter to start the discussion." : "The implementer starts first. Press Command-Enter to start.";
  const matches = start?.state === "unknown"
    ? start.matches.map((id) => conversations?.find((c) => c.id === id)).filter((c): c is Summary => !!c)
    : [];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[860px] flex-col gap-5 px-8 py-10">
        <header>
          <h1 className="text-[22px] font-bold leading-tight">New conversation in {project.name}</h1>
          <p className="mt-1 font-mono text-[12px] text-faint">{project.path}</p>
        </header>

        <fieldset disabled={starting} className="grid min-w-0 auto-cols-fr grid-flow-col gap-3">
          <legend className="sr-only">Conversation mode</legend>
          {MODES.map(({ mode, title, description }) => {
            const selected = mode === (values.brainstorm ? "brainstorm" : chat ? "chat" : "task");
            return (
              <label key={mode} className={starting ? "cursor-wait" : "cursor-pointer"}>
                <input
                  className="peer sr-only"
                  type="radio"
                  name="conversation-mode"
                  value={mode}
                  checked={selected}
                  onChange={() => update({ mode })}
                />
                <span
                  className={`flex h-full items-center gap-3 rounded-lg border px-4 py-3 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-impl peer-disabled:opacity-50 ${
                    selected
                      ? "border-impl bg-impl-soft text-impl ring-1 ring-impl"
                      : "border-line bg-panel hover:bg-sunk"
                  }`}
                >
                  <ModeIcon mode={mode} size={19} />
                  <span className="flex min-w-0 flex-col wrap-anywhere">
                    <span className="text-[15px] font-bold">{title}</span>
                    <span className="text-[13px] text-muted">
                      {mode === "brainstorm"
                        ? `${(draft?.brainstorm ?? defaults?.brainstorm)?.members.length ?? 2} agents`
                        : description}
                    </span>
                  </span>
                  {selected && <CircleCheck size={17} aria-hidden className="ml-auto shrink-0" />}
                </span>
              </label>
            );
          })}
        </fieldset>

        <TaskDescription
          label={values.brainstorm ? "Topic" : chat ? "Message" : "Task"}
          placeholder={values.brainstorm ? "Describe the topic for everyone. Type @ to mention an agent or file." : chat ? "Write a message. Type @ to find a project file." : undefined}
          agents={values.brainstorm?.members.map((member, index) => ({
            name: "Agent" + (index + 1), provider: member.provider, label: providerLabel(member),
          }))}
          ref={text}
          workspace={project.path}
          value={task}
          readOnly={starting}
          onChange={(t) => update({ task: t })}
          attachments={values.attachments}
          onAttachmentsChange={(paths) => update({ attachments: paths })}
          onAddingChange={setAdding}
          onStart={() => {
            if (ready && !starting) startTask(draftId);
          }}
        />

        {/* The form does not show "Save roles as defaults" or "Use the implementer settings for the reviewer",
            so that it is compact. Preferences saves the default roles and has the copy link. */}
        <div className="flex flex-col gap-3">
          {values.brainstorm ? (
            <PanelSetup
              value={values.brainstorm}
              workspace={project.path}
              change={(brainstorm) => update({ brainstorm })}
              disabled={starting}
            />
          ) : (
            ROLES.map((role) => {
              const choice = roles[role];
              if (choice === null) return null;
              const roleProvider = choice.provider;
              return (
                <RolePicker
                  key={chat ? "chat" : role}
                  label={chat ? "Agent" : undefined}
                  role={role}
                  value={choice}
                  workspace={project.path}
                  disabled={starting}
                  onChange={(v) => update(chat ? { chat_agent: v } : { roles: { [role]: v } })}
                >
                  {roleProvider && <RoleUsage provider={roleProvider} />}
                </RolePicker>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-end gap-6 rounded-lg border border-line bg-panel p-3">
          {!values.brainstorm && !chat && (
            <Field label="Review limit">
              <input
                type="number"
                min={1}
                step={1}
                className="w-24 rounded-md border border-line bg-panel px-2 py-1.5 disabled:opacity-50"
                value={maxReviews}
                disabled={starting}
                onChange={(e) => update({ max_reviews: reviewLimitFromInput(e.target.value) })}
              />
            </Field>
          )}
          <div className="flex flex-col gap-1 pb-1.5">
            <Toggle
              checked={yolo}
              disabled={starting}
              onChange={(v) =>
                update(values.brainstorm ? { brainstorm_yolo: v } : chat ? { chat_yolo: v } : { yolo: v })
              }
              label="Approve tool actions automatically (YOLO)"
            />
            {yolo && (
              <span className="text-[12px] text-wait">
                {values.brainstorm
                  ? "All members can run tools without your approval."
                  : chat
                    ? "The agent can run tools without your approval."
                    : "Both agents can run tools without your approval."}{" "}
                Questions still need your answer.
              </span>
            )}
          </div>
          {/* The debug display choice is hidden for now. A draft keeps its saved value, and the start uses it. */}
        </div>

        {start?.state === "failed" && (
          <p className="whitespace-pre-wrap rounded-md bg-block-soft px-3 py-2 text-block">{start.error}</p>
        )}
        {start?.state === "unknown" && (
          <div className="flex flex-col gap-2 rounded-md bg-wait-soft px-3 py-2 text-wait">
            <p className="flex items-start gap-2">
              <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span>
                Mash does not know if this conversation started. The backend stopped before it replied.
                <br />
                Check the conversations in {project.name} before you try again.
              </span>
            </p>
            {matches.length > 0 && (
              <div className="pl-6 text-ink">
                <p className="font-medium">{matches.length === 1 ? "Possible match:" : "Possible matches:"}</p>
                <ul className="mt-1 flex flex-col gap-1.5">
                  {matches.map((c) => (
                    <PossibleMatch
                      key={c.id}
                      summary={c}
                      onOpen={() => select({ project: project.path, conversation: c.id })}
                    />
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            className="px-4 py-2 text-[14px]"
            disabled={!ready || starting}
            title="Command-Enter"
            onClick={() => startTask(draftId)}
          >
            <Play size={15} />
            {starting
              ? chat
                ? "Starting the chat..."
                : "Starting the agents..."
              : values.brainstorm
                ? "Start brainstorm"
                : chat
                  ? "Start chat"
                  : "Start task"}
          </Button>
          {!isBlank(draft) && (
            <Button className="py-2" disabled={starting} onClick={(e) => discard(e.detail === 0)}>
              Discard draft
            </Button>
          )}
          {!warning && <span className="text-[12px] text-faint">{hint}</span>}
        </div>
        {/* The live region exists before the warning, so that a screen reader announces the warning one time. */}
        <div role="status">
          {warning && (
            <p className="flex items-start gap-2 text-[13px] text-wait">
              <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span>{warning}</span>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
