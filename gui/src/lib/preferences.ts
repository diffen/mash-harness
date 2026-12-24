// Preferences: the defaults for new conversations and app preferences. No runtime
// DOM imports, so `npm test` can run it in Node.
//
// The task roles go to ~/.mash/config.toml, as /save-defaults saves them. The CLI
// also reads them. The mode, chat agent, review limit, yolo choices, chimes,
// local file link handler, the default search checkboxes, and speech-to-text
// settings go to ~/.mash/gui-preferences.json: only the app uses them. See PROTOCOL.md 4.6.

import {
  EMPTY_SPEECH_KEY_DRAFT,
  speechPreferenceChanges,
  type SpeechEnvironment,
  type SpeechKeyDraft,
  type SpeechProfileKeyDrafts,
} from "./speech.ts";
import { ALL_SEARCH_SOURCES, normalizeSearchSources, sameSources } from "./taskSearch.ts";
import type { Defaults, DefaultsSavePatch, FileLinkHandler, Role, RoleChoice, Roles, TaskOutputMode } from "./types";

const ROLE_NAMES: readonly Role[] = ["implementer", "reviewer"];
const KEYS = ["provider", "model", "effort"] as const;
const FILE_LINK_HANDLERS: readonly FileLinkHandler[] = ["finder", "vscode", "cursor", "zed", "windsurf", "sublime", "copy"];
const TASK_OUTPUT_MODES: readonly TaskOutputMode[] = ["focused", "compact", "verbose"];

function sameChoice(a: RoleChoice, b: RoleChoice): boolean {
  return KEYS.every((key) => (a[key] || null) === (b[key] || null));
}

// True when both roles have the same provider, model, and effort. A reviewer
// of null (no reviewer) is the same only as another null reviewer.
export function sameRoles(a: Roles, b: Roles | undefined): boolean {
  return !!b && ROLE_NAMES.every((r) => {
    const x = a[r];
    const y = b[r];
    if (x === null || y === null) return x === y;
    return sameChoice(x, y);
  });
}

function cleanChoice(choice: RoleChoice): RoleChoice {
  return { provider: choice.provider, model: choice.model || null, effort: choice.effort || null };
}

export interface PreferenceChanges {
  // Values to save, including any earlier defaults that must stay unchanged.
  changes: DefaultsSavePatch;
  // Why the changes cannot be saved, or null.
  error: string | null;
}

// Task roles are saved together. Chat does not require task defaults.
export function preferenceChanges(
  saved: Defaults,
  form: Defaults,
  speechKey: SpeechKeyDraft = EMPTY_SPEECH_KEY_DRAFT,
  speechEnv?: SpeechEnvironment,
  speechProfileKeys?: SpeechProfileKeyDrafts,
): PreferenceChanges {
  const changes: DefaultsSavePatch = {};
  let error: string | null = null;
  // A user can select a provider and then return to the saved empty choice.
  const roles = saved.roles.reviewer === null && !form.roles.reviewer?.provider
    ? { ...form.roles, reviewer: null }
    : form.roles;
  if (!sameRoles(roles, saved.roles)) {
    const { implementer, reviewer } = roles;
    if (implementer.provider && (reviewer === null || reviewer.provider)) {
      changes.roles = { implementer: cleanChoice(implementer), reviewer: reviewer === null ? null : cleanChoice(reviewer) };
    } else error = "Select a provider for both roles.";
  }
  // Keep the previous values when a task edit would change a legacy fallback.
  const reviewerToggled = changes.roles && (changes.roles.reviewer === null) !== (saved.roles.reviewer === null);
  if (form.default_mode !== saved.default_mode || reviewerToggled) {
    changes.default_mode = form.default_mode;
  }
  const keepAgent = changes.roles && form.chat_agent.provider && sameChoice(saved.chat_agent, saved.roles.implementer)
    && !sameChoice(form.roles.implementer, saved.roles.implementer);
  if (keepAgent || !sameChoice(form.chat_agent, saved.chat_agent)) {
    if (form.chat_agent.provider) changes.chat_agent = cleanChoice(form.chat_agent);
    else error ??= "Select a provider for the chat agent.";
  }
  if (JSON.stringify(form.brainstorm) !== JSON.stringify(saved.brainstorm)) {
    if (form.brainstorm?.members.some(m => !m.provider)) error = "Choose a provider for each panel member.";
    else changes.brainstorm = form.brainstorm;
  }
  if (form.brainstorm_yolo !== saved.brainstorm_yolo) changes.brainstorm_yolo = form.brainstorm_yolo;
  if (form.chat_yolo !== saved.chat_yolo) changes.chat_yolo = form.chat_yolo;
  if (form.max_reviews !== saved.max_reviews) {
    if (Number.isSafeInteger(form.max_reviews) && form.max_reviews > 0) changes.max_reviews = form.max_reviews;
    else error ??= "Enter a review limit of 1 or more.";
  }
  if (form.yolo !== saved.yolo) changes.yolo = form.yolo;
  if (form.completion_chime !== saved.completion_chime) changes.completion_chime = form.completion_chime;
  if (form.input_chime !== saved.input_chime) changes.input_chime = form.input_chime;
  if (form.file_link_handler !== saved.file_link_handler) {
    if (FILE_LINK_HANDLERS.includes(form.file_link_handler)) changes.file_link_handler = form.file_link_handler;
    else error ??= "Select a valid action for local file links.";
  }
  if (form.task_output_mode !== saved.task_output_mode) {
    if (TASK_OUTPUT_MODES.includes(form.task_output_mode)) changes.task_output_mode = form.task_output_mode;
    else error ??= "Select a valid task output mode.";
  }
  const validSources = Array.isArray(form.search_sources) && form.search_sources.every((s) => ALL_SEARCH_SOURCES.includes(s));
  if (!validSources) {
    error ??= "Select valid default search sources.";
  } else {
    const normalized = normalizeSearchSources(form.search_sources);
    if (normalized.length === 0) {
      error ??= "Select at least one default search source.";
    } else if (!sameSources(normalized, saved.search_sources)) {
      changes.search_sources = normalized;
    }
  }
  if (form.search_include_hidden !== saved.search_include_hidden) {
    changes.search_include_hidden = form.search_include_hidden;
  }
  const speechResult = speechPreferenceChanges(saved.speech, form.speech, speechKey, speechEnv, speechProfileKeys);
  if (speechResult.error) {
    error ??= speechResult.error;
  } else if (speechResult.patch) {
    changes.speech = speechResult.patch;
  }
  return { changes, error };
}

// True for Command-Comma on macOS and Control-Comma on other systems. The
// desktop menu has the same shortcut. A browser has no app menu.
export function isPreferencesShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): boolean {
  if (e.key !== "," || e.altKey || e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
