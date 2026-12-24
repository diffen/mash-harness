import { openPhone } from "./PhoneAccess";
import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Play } from "lucide-react";
import { useStore } from "../store";
import { desktop } from "../lib/backend";
import { playCompletionChime, playInputChime } from "../lib/chime";
import { reviewLimitFromInput } from "../lib/drafts";
import { FILE_LINK_HANDLERS, fileLinkHandlerLabel } from "../lib/links";
import { preferenceChanges } from "../lib/preferences";
import {
  AZURE_MAI_DEFAULT_DEPLOYMENT,
  AZURE_MAI_MODEL,
  AZURE_MAI_MODEL_OPTIONS,
  AZURE_MAI_STREAMING_MODEL,
  EMPTY_SPEECH_KEY_DRAFT,
  isAzureMaiModel,
  normalizeSpeechPreferences,
  selectAzureMaiModel,
  speechEndpointWarning,
  speechProviderOptions,
  updateAzureMaiProfileField,
  type SpeechKeyDraft,
} from "../lib/speech";
import { ALL_SEARCH_SOURCES, DEFAULT_SEARCH_SOURCES, SEARCH_SOURCES, sameSources, toggleSearchSource } from "../lib/taskSearch";
import { OUTPUT_MODE_PREFERENCE_LABELS, TASK_OUTPUT_MODES } from "../lib/timelineView";
import {
  ROLES,
  type AzureMaiModel,
  type Defaults,
  type FileLinkHandler,
  type Role,
  type SpeechProvider,
  type TaskOutputMode,
} from "../lib/types";
import { PanelSetup } from "./Brainstorm";
import { emptyPanel } from "../lib/drafts";
import { RolePicker } from "./RolePicker";
import { Button, Field, Modal, ModeIcon, Select, Toggle } from "./ui";

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
export const PREFERENCES_SHORTCUT = IS_MAC ? "Command-Comma" : "Control-Comma";

const DEFAULT_ROLE_LABELS: Record<Role, string> = {
  implementer: "Default Implementer",
  reviewer: "Default Reviewer",
};

// Edit > Preferences: the defaults for new conversations, editor links, and search
// screens. A draft keeps the values that the user changed in it, and follows
// the defaults for the other values.
export function PreferencesDialog({
  open,
  onOpenChange,
  initialSection = "general",
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initialSection?: "general" | "speech" | null;
}) {
  const defaults = useStore((s) => s.defaults);
  const home = useStore((s) => s.home);
  const project = useStore((s) => s.selection?.project ?? s.projects[0]?.path ?? null);
  const savePreferences = useStore((s) => s.savePreferences);
  const setToast = useStore((s) => s.setToast);
  const [form, setForm] = useState<Defaults | null>(null);
  const [profileKeys, setProfileKeys] = useState<Record<AzureMaiModel, SpeechKeyDraft>>({
    "MAI-Transcribe-2.5": { ...EMPTY_SPEECH_KEY_DRAFT },
    "MAI-Transcribe-2-Streaming": { ...EMPTY_SPEECH_KEY_DRAFT },
  });
  const [clearAllSpeechKeys, setClearAllSpeechKeys] = useState(false);
  const [showSpeechApiKey, setShowSpeechApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviewerProvider = useRef<HTMLSelectElement>(null);
  const speechSection = useRef<HTMLElement>(null);
  const speechProviderSelect = useRef<HTMLSelectElement>(null);

  // Each opening starts from the saved defaults.
  useEffect(() => {
    if (!open) return;
    setForm(defaults ? { ...defaults, speech: normalizeSpeechPreferences(defaults.speech) } : null);
    setProfileKeys({
      "MAI-Transcribe-2.5": { ...EMPTY_SPEECH_KEY_DRAFT },
      "MAI-Transcribe-2-Streaming": { ...EMPTY_SPEECH_KEY_DRAFT },
    });
    setClearAllSpeechKeys(false);
    setShowSpeechApiKey(false);
    setError(null);
    // Only `open`: do not reset the form when the defaults change while the
    // dialog is open.
  }, [open]);

  // Scroll to and focus the speech section when opened from a dictation control.
  useEffect(() => {
    if (!open || !form || initialSection !== "speech") return;
    const frame = window.requestAnimationFrame(() => {
      speechSection.current?.scrollIntoView({ block: "start" });
      speechProviderSelect.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, !!form, initialSection]);

  // The model lists of a provider can depend on the folder. Use the open project.
  const workspace = project ?? home;
  const speechEnv = { isMac: IS_MAC, isDesktop: desktop };
  const activeAzureModel: AzureMaiModel =
    form?.speech.provider === "azure_mai" && isAzureMaiModel(form.speech.model)
      ? form.speech.model
      : AZURE_MAI_MODEL;
  const activeKeyDraft =
    form?.speech.provider === "azure_mai"
      ? profileKeys[activeAzureModel]
      : { apiKey: "", clearApiKey: clearAllSpeechKeys };
  const result = form && defaults
    ? preferenceChanges(defaults, form, activeKeyDraft, speechEnv, profileKeys)
    : null;
  const changed = !!result && Object.keys(result.changes).length > 0;
  const providerOptions = form ? speechProviderOptions(speechEnv, form.speech.provider) : [];
  const isAzureStreaming = form?.speech.provider === "azure_mai" && activeAzureModel === AZURE_MAI_STREAMING_MODEL;
  const endpointWarning =
    form?.speech.provider === "azure_mai" ? speechEndpointWarning(activeAzureModel, form.speech.endpoint) : null;

  const save = async () => {
    if (!result || result.error || !changed) return;
    setSaving(true);
    setError(null);
    try {
      await savePreferences(result.changes);
      onOpenChange(false);
      const hasConversationDefaults = ["default_mode", "brainstorm", "brainstorm_yolo", "chat_agent", "chat_yolo", "roles", "max_reviews", "yolo"]
        .some((key) => key in result.changes);
      const hasSearchDefaults = "search_sources" in result.changes || "search_include_hidden" in result.changes;
      setToast(
        hasConversationDefaults && hasSearchDefaults
          ? "Preferences saved. New conversations and search screens use them."
          : hasConversationDefaults
            ? "Preferences saved. New conversations use them."
            : hasSearchDefaults
              ? "Preferences saved. New search screens use them."
              : "Preferences saved.",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={(v) => !saving && onOpenChange(v)} title="Preferences" wide>
      {desktop && <Button className="mb-4" onClick={()=>{onOpenChange(false);openPhone()}}>Phone access…</Button>}
      {!form || !workspace ? (
        <p className="text-muted">Mash shows the preferences when the backend runs.</p>
      ) : (
        <form
          noValidate
          className="preferences-form flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <nav aria-label="Preference sections" className="sticky -top-5 z-10 -mx-5 flex gap-1 overflow-x-auto border-y border-line bg-panel px-4 py-2">
            {["General", "Chat", "Task", "Brainstorm", "Sounds", "Display", "Editor", "Search", "Speech"].map(label => (
              <button
                key={label}
                type="button"
                className="rounded-md px-2 py-1 text-[13px] font-medium hover:bg-sunk focus-visible:bg-impl-soft"
                onClick={() => {
                  const heading = document.getElementById("pref-" + label.toLowerCase() + "-heading");
                  heading?.scrollIntoView({ block: "start" });
                  heading?.focus({ preventScroll: true });
                }}
              >
                {label}
              </button>
            ))}
          </nav>
          <section aria-labelledby="pref-general-heading" className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <h3 id="pref-general-heading" tabIndex={-1} className="text-[14px] font-bold text-ink">
                Conversation preferences
              </h3>
              <p className="text-[12px] text-muted">
                A draft keeps its mode and the settings that you changed.
              </p>
            </div>

            <fieldset disabled={saving} className="min-w-0 disabled:opacity-50">
              <legend className="mb-1.5 font-bold">Default conversation mode</legend>
              <div className="flex flex-wrap gap-2">
                {(["chat", "task", "brainstorm"] as const).map((mode) => (
                  <label
                    key={mode}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-line px-3 py-1.5 font-medium hover:bg-sunk has-checked:border-impl has-checked:bg-impl-soft has-checked:text-impl"
                  >
                    <input
                      type="radio"
                      name="default-mode"
                      value={mode}
                      checked={form.default_mode === mode}
                      onChange={() => setForm({ ...form, default_mode: mode })}
                      className="size-4 accent-impl"
                    />
                    <ModeIcon mode={mode} size={17} />
                    {mode === "chat" ? "Chat" : mode === "brainstorm" ? "Brainstorm" : "Task"}
                  </label>
                ))}
              </div>
            </fieldset>

          </section>
          <section aria-labelledby="pref-chat-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <h3 id="pref-chat-heading" tabIndex={-1} className="text-[14px] font-bold">Chat defaults</h3>
            <RolePicker
              role="implementer"
              label="Default chat agent"
              value={form.chat_agent}
              workspace={workspace}
              disabled={saving}
              onChange={(chat_agent) => setForm({ ...form, chat_agent })}
            >
              <Toggle
                checked={form.chat_yolo}
                disabled={saving}
                onChange={(chat_yolo) => setForm({ ...form, chat_yolo })}
                label="Approve tool actions automatically in new chats (YOLO)"
              />
              {form.chat_yolo && (
                <p className="text-[12px] text-wait">
                  The agent can run tools without your approval. Questions still need your answer.
                </p>
              )}
            </RolePicker>

          </section>
          <section aria-labelledby="pref-task-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <h3 id="pref-task-heading" tabIndex={-1} className="text-[14px] font-bold">Task defaults</h3>
            <div className="flex flex-col gap-3">
              {ROLES.map((role) => {
                const choice = form.roles[role] ?? { provider: null, model: null, effort: null };
                return (
                  <RolePicker
                    key={role}
                    role={role}
                    label={DEFAULT_ROLE_LABELS[role]}
                    providerRef={role === "reviewer" ? reviewerProvider : undefined}
                    value={choice}
                    workspace={workspace}
                    disabled={saving}
                    onChange={(v) => setForm({ ...form, roles: { ...form.roles, [role]: v } })}
                  >
                    {role === "reviewer" && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-muted">
                        <button
                          type="button"
                          className="enabled:hover:text-ink disabled:opacity-50"
                          onClick={() => setForm({ ...form, roles: { ...form.roles, reviewer: { ...form.roles.implementer } } })}
                          disabled={!form.roles.implementer.provider}
                        >
                          Use the default implementer settings for the default reviewer
                        </button>
                        {form.roles.reviewer === null || (defaults?.roles.reviewer === null && !choice.provider) ? (
                          <p>No default reviewer. The terminal starts in Chat. Select a reviewer before you start a task.</p>
                        ) : (
                          <button
                            type="button"
                            className="enabled:hover:text-ink disabled:opacity-50"
                            onClick={() => {
                              reviewerProvider.current?.focus();
                              setForm({ ...form, roles: { ...form.roles, reviewer: null } });
                            }}
                            disabled={!form.roles.implementer.provider}
                          >
                            Clear default reviewer
                          </button>
                        )}
                      </div>
                    )}
                  </RolePicker>
                );
              })}
            </div>

            <div className="flex flex-wrap items-end gap-6 rounded-lg border border-line bg-panel p-3">
              <Field label="Default review limit">
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="w-24 rounded-md border border-line bg-panel px-2 py-1.5 disabled:opacity-50"
                  value={form.max_reviews}
                  disabled={saving}
                  onChange={(e) => setForm({ ...form, max_reviews: reviewLimitFromInput(e.target.value) })}
                />
              </Field>
              <div className="flex flex-col gap-1 pb-1.5">
                <Toggle
                  checked={form.yolo}
                  disabled={saving}
                  onChange={(v) => setForm({ ...form, yolo: v })}
                  label="Approve tool actions automatically in new tasks (YOLO)"
                />
                {form.yolo && (
                  <span className="text-[12px] text-wait">
                    New tasks start with YOLO on. Both agents can then run tools without your approval. Questions still need your answer.
                  </span>
                )}
              </div>
            </div>

          </section>
          <section aria-labelledby="pref-brainstorm-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <h3 id="pref-brainstorm-heading" tabIndex={-1} className="text-[14px] font-bold">Brainstorm defaults</h3>
            <PanelSetup
              workspace={workspace}
              disabled={saving}
              value={form.brainstorm ?? emptyPanel()}
              change={(brainstorm) => setForm({ ...form, brainstorm })}
            />
            <Toggle
              label="Approve tool actions automatically in new brainstorms (YOLO)"
              checked={!!form.brainstorm_yolo}
              disabled={saving}
              onChange={(brainstorm_yolo) => setForm({ ...form, brainstorm_yolo })}
            />
          </section>
          <section aria-labelledby="pref-sounds-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <h3 id="pref-sounds-heading" tabIndex={-1} className="text-[14px] font-bold">Notification sounds</h3>
            <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-panel p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-line accent-impl disabled:opacity-50"
                    checked={form.completion_chime}
                    disabled={saving}
                    onChange={(e) => setForm({ ...form, completion_chime: e.target.checked })}
                  />
                  <span>Play a chime when a task is complete</span>
                </label>
                <Button
                  type="button"
                  className="px-2.5 py-1 text-[12px]"
                  disabled={saving}
                  aria-label="Play the task completion chime"
                  title="Play the task completion chime"
                  onClick={() => void playCompletionChime()}
                >
                  <Play size={11} fill="currentColor" aria-hidden />
                  Play
                </Button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-line accent-impl disabled:opacity-50"
                    checked={form.input_chime}
                    disabled={saving}
                    onChange={(e) => setForm({ ...form, input_chime: e.target.checked })}
                  />
                  <span>Play a chime when user input is required</span>
                </label>
                <Button
                  type="button"
                  className="px-2.5 py-1 text-[12px]"
                  disabled={saving}
                  aria-label="Play the user input chime"
                  title="Play the user input chime"
                  onClick={() => void playInputChime()}
                >
                  <Play size={11} fill="currentColor" aria-hidden />
                  Play
                </Button>
              </div>
            </div>
          </section>

          <section aria-labelledby="pref-display-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="pref-display-heading" tabIndex={-1} className="text-[14px] font-bold text-ink">
                Display preferences
              </h3>
              <p className="text-[12px] text-muted">
                Select the default detail level for task conversations.
              </p>
            </div>

            <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-panel p-3">
              <Field
                label="Default task output"
                hint="Used for task conversations."
              >
                <Select
                  className="max-w-md"
                  value={form.task_output_mode}
                  disabled={saving}
                  onChange={(e) => setForm({ ...form, task_output_mode: e.target.value as TaskOutputMode })}
                >
                  {TASK_OUTPUT_MODES.map((value) => (
                    <option key={value} value={value}>
                      {OUTPUT_MODE_PREFERENCE_LABELS[value]}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </section>

          <section aria-labelledby="pref-editor-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="pref-editor-heading" tabIndex={-1} className="text-[14px] font-bold text-ink">
                Editor preferences
              </h3>
              <p className="text-[12px] text-muted">
                Select how local file links in Markdown open.
              </p>
            </div>

            <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-panel p-3">
              <Field
                label="Local file links"
                hint={
                  IS_MAC
                    ? "Used when you click a local file link in Markdown. Folders, app bundles, and unavailable editors fall back to Show in Finder. Web links open in your browser."
                    : "Used when you click a local file link in Markdown. Folders and unavailable editors fall back to Show in file manager. Web links open in your browser."
                }
              >
                <Select
                  className="max-w-xs"
                  value={form.file_link_handler}
                  disabled={saving}
                  onChange={(e) => setForm({ ...form, file_link_handler: e.target.value as FileLinkHandler })}
                >
                  {FILE_LINK_HANDLERS.map((value) => (
                    <option key={value} value={value}>
                      {fileLinkHandlerLabel(value, IS_MAC)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </section>

          <section aria-labelledby="pref-search-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="pref-search-heading" tabIndex={-1} className="text-[14px] font-bold text-ink">
                Search preferences
              </h3>
              <p className="text-[12px] text-muted">
                These checkboxes start selected when you open a new search in Search conversations.
              </p>
            </div>

            <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-muted">Default search sources</span>
                <div className="flex items-center gap-3 text-[12px]">
                  <button
                    type="button"
                    disabled={saving || sameSources(form.search_sources, DEFAULT_SEARCH_SOURCES)}
                    onClick={() => setForm({ ...form, search_sources: [...DEFAULT_SEARCH_SOURCES] })}
                    className="text-muted enabled:hover:text-ink disabled:opacity-40"
                  >
                    Recommended
                  </button>
                  <button
                    type="button"
                    disabled={saving || sameSources(form.search_sources, ALL_SEARCH_SOURCES)}
                    onClick={() => setForm({ ...form, search_sources: [...ALL_SEARCH_SOURCES] })}
                    className="text-muted enabled:hover:text-ink disabled:opacity-40"
                  >
                    All
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-x-5 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
                {SEARCH_SOURCES.map((meta) => {
                  const checked = form.search_sources.includes(meta.id);
                  return (
                    <label
                      key={meta.id}
                      title={meta.description}
                      className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px] text-ink"
                    >
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-line accent-impl disabled:opacity-50"
                        checked={checked}
                        disabled={saving}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            search_sources: toggleSearchSource(form.search_sources, meta.id, e.target.checked),
                          })
                        }
                      />
                      <span>{meta.label}</span>
                    </label>
                  );
                })}
              </div>

              <div className="border-t border-line pt-2.5">
                <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px] text-ink">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border-line accent-impl disabled:opacity-50"
                    checked={form.search_include_hidden}
                    disabled={saving}
                    onChange={(e) => setForm({ ...form, search_include_hidden: e.target.checked })}
                  />
                  <span>Include hidden conversations</span>
                </label>
              </div>
            </div>
          </section>

          <section ref={speechSection} aria-labelledby="pref-speech-heading" className="flex flex-col gap-3 border-t border-line pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 id="pref-speech-heading" tabIndex={-1} className="text-[14px] font-bold text-ink">
                Speech-to-text preferences
              </h3>
              <p className="text-[12px] text-muted">
                Configure speech-to-text dictation for input text boxes. Vosk and Faster-Whisper local models will be added in a future release.
              </p>
            </div>

            <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3.5">
              <Field label="Provider">
                <Select
                  ref={speechProviderSelect}
                  className="max-w-xs"
                  value={form.speech.provider}
                  disabled={saving}
                  onChange={(e) => {
                    const provider = e.target.value as SpeechProvider;
                    if (provider === "azure_mai") {
                      const nextModel: AzureMaiModel = isAzureMaiModel(defaults?.speech.model)
                        ? defaults!.speech.model
                        : AZURE_MAI_MODEL;
                      setForm({
                        ...form,
                        speech: selectAzureMaiModel(form.speech, nextModel),
                      });
                    } else {
                      setForm({
                        ...form,
                        speech: {
                          ...form.speech,
                          provider,
                          model: null,
                          deployment: "",
                        },
                      });
                    }
                    setShowSpeechApiKey(false);
                  }}
                >
                  {providerOptions.map((option) => (
                    <option key={option.id} value={option.id} disabled={!option.supported}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>

              {form.speech.provider === "apple_speech" && (
                <div className="flex flex-col gap-1 text-[12px] text-muted">
                  <p>
                    Streams live words as you speak using macOS built-in Apple Speech Recognition. No endpoint or API key is required. macOS asks for Speech Recognition and Microphone access before the first recording. When on-device recognition is not available for your Mac or language, macOS sends the audio to Apple for recognition and recordings are limited to 1 minute.
                  </p>
                  {(!IS_MAC || !desktop) && (
                    <p className="text-wait">
                      {!IS_MAC
                        ? "Apple Speech is available only on macOS. Select another provider on this system."
                        : "Apple Speech runs in the macOS desktop app and is unavailable in browser development mode."}
                    </p>
                  )}
                </div>
              )}

              {form.speech.provider === "azure_mai" && (
                <>
                  <Field
                    label="Model"
                    hint={
                      isAzureStreaming
                        ? "Streams live words as you speak through your Microsoft Foundry deployment. Each Azure model keeps its own saved endpoint and API key."
                        : "Records full audio and transcribes on Stop for full context. Each Azure model keeps its own saved endpoint and API key."
                    }
                  >
                    <Select
                      className="max-w-xs"
                      value={activeAzureModel}
                      disabled={saving}
                      onChange={(e) => {
                        const nextModel = e.target.value as AzureMaiModel;
                        setForm({
                          ...form,
                          speech: selectAzureMaiModel(form.speech, nextModel),
                        });
                        setShowSpeechApiKey(false);
                      }}
                    >
                      {AZURE_MAI_MODEL_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  </Field>

                  <Field
                    label="Endpoint"
                    hint={
                      isAzureStreaming
                        ? "Enter your Microsoft Foundry resource endpoint (https://<resource>.services.ai.azure.com) or the full Realtime WebSocket URL (wss://<resource>.services.ai.azure.com/mai/v1/realtime?intent=transcription). /mai/v1/realtime?intent=transcription is added automatically when omitted."
                        : "Enter your Azure Speech endpoint URL. Regional *.stt.speech.microsoft.com URLs are converted automatically."
                    }
                  >
                    <input
                      type="text"
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={
                        isAzureStreaming
                          ? "https://your-resource.services.ai.azure.com or wss://.../mai/v1/realtime?intent=transcription"
                          : "https://eastus.api.cognitive.microsoft.com"
                      }
                      className="w-full rounded-md border border-line bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink disabled:opacity-50"
                      value={form.speech.endpoint}
                      disabled={saving}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          speech: updateAzureMaiProfileField(form.speech, activeAzureModel, {
                            endpoint: e.target.value,
                          }),
                        })
                      }
                    />
                    {endpointWarning && (
                      <p className="mt-1 text-[12px] text-wait">{endpointWarning}</p>
                    )}
                  </Field>

                  {isAzureStreaming && (
                    <Field
                      label="Deployment name"
                      hint={`Enter the exact deployment name from your Microsoft Foundry project (default: ${AZURE_MAI_DEFAULT_DEPLOYMENT}).`}
                    >
                      <input
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={AZURE_MAI_DEFAULT_DEPLOYMENT}
                        className="max-w-xs rounded-md border border-line bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink disabled:opacity-50"
                        value={form.speech.deployment ?? AZURE_MAI_DEFAULT_DEPLOYMENT}
                        disabled={saving}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            speech: updateAzureMaiProfileField(form.speech, AZURE_MAI_STREAMING_MODEL, {
                              deployment: e.target.value,
                            }),
                          })
                        }
                      />
                    </Field>
                  )}

                  <Field
                    label="API key"
                    hint={
                      form.speech.has_api_key && !activeKeyDraft.clearApiKey && !activeKeyDraft.apiKey
                        ? `An API key is saved for ${activeAzureModel} in ~/.mash/gui-preferences.json. Leave this field blank to keep it, or enter a new key to replace it.`
                        : "Saved with owner-only permissions in ~/.mash/gui-preferences.json."
                    }
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type={showSpeechApiKey ? "text" : "password"}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          form.speech.has_api_key && !activeKeyDraft.clearApiKey
                            ? "Saved API key (leave blank to keep)"
                            : isAzureStreaming
                              ? "Enter your Microsoft Foundry API key"
                              : "Enter your Azure Speech API key"
                        }
                        className="min-w-0 flex-1 rounded-md border border-line bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink disabled:opacity-50"
                        value={activeKeyDraft.apiKey}
                        disabled={saving}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setProfileKeys((prev) => ({
                            ...prev,
                            [activeAzureModel]: {
                              apiKey: nextVal,
                              clearApiKey: nextVal ? false : prev[activeAzureModel].clearApiKey,
                            },
                          }));
                        }}
                      />
                      {activeKeyDraft.apiKey && (
                        <Button
                          type="button"
                          className="px-2 py-1.5 text-[12px]"
                          disabled={saving}
                          aria-label={showSpeechApiKey ? "Hide API key" : "Show API key"}
                          title={showSpeechApiKey ? "Hide API key" : "Show API key"}
                          onClick={() => setShowSpeechApiKey((v) => !v)}
                        >
                          {showSpeechApiKey ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                        </Button>
                      )}
                      {form.speech.has_api_key && !activeKeyDraft.apiKey && (
                        <Button
                          type="button"
                          className="px-2.5 py-1.5 text-[12px]"
                          disabled={saving}
                          onClick={() =>
                            setProfileKeys((prev) => ({
                              ...prev,
                              [activeAzureModel]: {
                                ...prev[activeAzureModel],
                                clearApiKey: !prev[activeAzureModel].clearApiKey,
                              },
                            }))
                          }
                        >
                          {activeKeyDraft.clearApiKey ? "Keep saved key" : "Clear key"}
                        </Button>
                      )}
                    </div>
                  </Field>
                </>
              )}

              {form.speech.provider !== "azure_mai" && form.speech.has_api_key && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-[12px] text-muted">
                  <span>
                    {clearAllSpeechKeys
                      ? "Saved speech API keys will be removed when you save."
                      : "A speech API key is saved in ~/.mash/gui-preferences.json."}
                  </span>
                  <Button
                    type="button"
                    className="px-2.5 py-1 text-[12px]"
                    disabled={saving}
                    onClick={() => setClearAllSpeechKeys((v) => !v)}
                  >
                    {clearAllSpeechKeys ? "Keep saved keys" : "Clear saved keys"}
                  </Button>
                </div>
              )}
              {IS_MAC && (
                <p className="border-t border-line pt-2.5 text-[12px] text-faint">
                  Tip: macOS system Dictation (Edit &gt; Start Dictation or your macOS Dictation shortcut) also works directly in every mash text box without configuring a provider.
                </p>
              )}
            </div>
          </section>

          <p className="text-[12px] text-faint">
            Mash saves the task roles in ~/.mash/config.toml. The terminal also uses these roles. The other settings apply only to the app.
          </p>

          <div className="sticky -bottom-5 -mx-5 -mb-5 flex flex-col gap-2 border-t border-line bg-panel px-5 py-3">
            {(error || result?.error) && <p className="whitespace-pre-wrap rounded-md bg-block-soft px-3 py-2 text-[13px] text-block">{error ?? result?.error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" disabled={saving} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={saving || !changed || !!result?.error}>
                {saving ? "Saving..." : "Save"}
              </Button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}
