// Speech-to-text helpers: configuration validation, transcript insertion,
// 16 kHz / 24 kHz mono resampling, raw PCM16 and WAV encoding. No runtime DOM
// imports, so `npm test` can run all logic directly in Node.

import type {
  AzureMaiModel,
  SpeechPreferences,
  SpeechProfile,
  SpeechProfileSavePatch,
  SpeechProvider,
  SpeechSavePatch,
} from "./types";

export const SPEECH_PROVIDERS: readonly SpeechProvider[] = ["none", "apple_speech", "azure_mai"];
export const AZURE_MAI_MODEL: AzureMaiModel = "MAI-Transcribe-2.5";
export const AZURE_MAI_STREAMING_MODEL: AzureMaiModel = "MAI-Transcribe-2-Streaming";
export const AZURE_MAI_DEFAULT_DEPLOYMENT = "MAI-Transcribe-2-Streaming";
export const AZURE_MAI_MODELS: readonly AzureMaiModel[] = [AZURE_MAI_MODEL, AZURE_MAI_STREAMING_MODEL];
export const AZURE_MAI_MODEL_OPTIONS: readonly { value: AzureMaiModel; label: string }[] = [
  { value: AZURE_MAI_STREAMING_MODEL, label: "MAI-Transcribe-2.0 Streaming (live)" },
  { value: AZURE_MAI_MODEL, label: "MAI-Transcribe-2.5 (full audio on Stop)" },
];

export const TARGET_SAMPLE_RATE = 16_000;
export const MAX_RECORDING_SECONDS = 300; // 5 minutes (~9.6 MB as 16 kHz mono WAV; ~14.4 MB at 24 kHz PCM)
export const APPLE_SERVER_MAX_RECORDING_SECONDS = 60; // Apple limits server-based recognition to ~1 minute
export const WAV_LEAD_SILENCE_MS = 250;
export const WAV_TAIL_SILENCE_MS = 250;
export const WAV_FADE_IN_MS = 10;
const MAX_DEPLOYMENT_CHARS = 128;

export function isAzureMaiModel(model: unknown): model is AzureMaiModel {
  return model === AZURE_MAI_MODEL || model === AZURE_MAI_STREAMING_MODEL;
}

export function isStreamingSpeechConfig(speech?: SpeechPreferences | null): boolean {
  return speech?.provider === "azure_mai" && speech.model === AZURE_MAI_STREAMING_MODEL;
}

export function recordingLimitSeconds(provider: SpeechProvider, appleOnDevice?: boolean): number {
  if (provider === "apple_speech" && appleOnDevice === false) {
    return APPLE_SERVER_MAX_RECORDING_SECONDS;
  }
  return MAX_RECORDING_SECONDS;
}

export function defaultSpeechProfiles(): Record<AzureMaiModel, SpeechProfile> {
  return {
    "MAI-Transcribe-2.5": { endpoint: "", has_api_key: false },
    "MAI-Transcribe-2-Streaming": {
      endpoint: "",
      deployment: AZURE_MAI_DEFAULT_DEPLOYMENT,
      has_api_key: false,
    },
  };
}

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  provider: "none",
  endpoint: "",
  model: null,
  deployment: "",
  has_api_key: false,
  profiles: defaultSpeechProfiles(),
};

export interface SpeechProviderOption {
  id: string;
  label: string;
  supported: boolean;
}

export interface SpeechEnvironment {
  isMac: boolean;
  isDesktop: boolean;
}

const DEFAULT_SPEECH_ENV: SpeechEnvironment = { isMac: true, isDesktop: true };

export function speechProviderOptions(
  env: SpeechEnvironment,
  currentProvider?: SpeechProvider,
): SpeechProviderOption[] {
  const options: SpeechProviderOption[] = [{ id: "none", label: "Off", supported: true }];
  if (env.isMac || currentProvider === "apple_speech") {
    options.push({
      id: "apple_speech",
      label: !env.isMac
        ? "Apple Speech (macOS only)"
        : env.isDesktop
          ? "Apple Speech (macOS)"
          : "Apple Speech (macOS desktop app only)",
      supported: env.isMac && env.isDesktop,
    });
  }
  options.push(
    { id: "azure_mai", label: "Azure Speech / MAI", supported: true },
    { id: "vosk", label: "Vosk (local — planned)", supported: false },
    { id: "faster_whisper", label: "Faster-Whisper (local — planned)", supported: false },
  );
  return options;
}

export interface SpeechKeyDraft {
  apiKey: string;
  clearApiKey: boolean;
}

export type SpeechProfileKeyDrafts = Partial<Record<AzureMaiModel, SpeechKeyDraft>>;

export const EMPTY_SPEECH_KEY_DRAFT: SpeechKeyDraft = {
  apiKey: "",
  clearApiKey: false,
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;

export function normalizeSpeechProfiles(raw?: SpeechPreferences | null): Record<AzureMaiModel, SpeechProfile> {
  const profiles = defaultSpeechProfiles();
  if (!raw) return profiles;

  const rawProfiles = raw.profiles;
  if (rawProfiles && typeof rawProfiles === "object") {
    const p25 = rawProfiles[AZURE_MAI_MODEL];
    if (p25 && typeof p25 === "object") {
      profiles[AZURE_MAI_MODEL] = {
        endpoint: typeof p25.endpoint === "string" ? p25.endpoint : "",
        has_api_key: Boolean(p25.has_api_key),
      };
    }
    const p2s = rawProfiles[AZURE_MAI_STREAMING_MODEL];
    if (p2s && typeof p2s === "object") {
      profiles[AZURE_MAI_STREAMING_MODEL] = {
        endpoint: typeof p2s.endpoint === "string" ? p2s.endpoint : "",
        deployment:
          typeof p2s.deployment === "string" && p2s.deployment.trim()
            ? p2s.deployment
            : AZURE_MAI_DEFAULT_DEPLOYMENT,
        has_api_key: Boolean(p2s.has_api_key),
      };
    }
    return profiles;
  }

  // Legacy flat payload without `profiles`: populate the active model's profile.
  const owner: AzureMaiModel = raw.model === AZURE_MAI_STREAMING_MODEL ? AZURE_MAI_STREAMING_MODEL : AZURE_MAI_MODEL;
  profiles[owner] = {
    endpoint: typeof raw.endpoint === "string" ? raw.endpoint : "",
    has_api_key: Boolean(raw.has_api_key),
    ...(owner === AZURE_MAI_STREAMING_MODEL
      ? {
          deployment:
            typeof raw.deployment === "string" && raw.deployment.trim()
              ? raw.deployment
              : AZURE_MAI_DEFAULT_DEPLOYMENT,
        }
      : {}),
  };
  return profiles;
}

export function normalizeSpeechPreferences(raw?: SpeechPreferences | null): SpeechPreferences {
  if (!raw || !SPEECH_PROVIDERS.includes(raw.provider)) {
    return { ...DEFAULT_SPEECH_PREFERENCES, profiles: defaultSpeechProfiles() };
  }
  const provider = raw.provider;
  const profiles = normalizeSpeechProfiles(raw);
  if (provider === "azure_mai") {
    const model: AzureMaiModel = isAzureMaiModel(raw.model) ? raw.model : AZURE_MAI_MODEL;
    const active = profiles[model];
    const endpoint = typeof raw.endpoint === "string" ? raw.endpoint : active.endpoint;
    const deployment =
      model === AZURE_MAI_STREAMING_MODEL
        ? typeof raw.deployment === "string"
          ? raw.deployment
          : active.deployment ?? AZURE_MAI_DEFAULT_DEPLOYMENT
        : "";
    const has_api_key = raw.profiles ? Boolean(active.has_api_key) : Boolean(raw.has_api_key);
    profiles[model] = {
      ...active,
      endpoint,
      has_api_key,
      ...(model === AZURE_MAI_STREAMING_MODEL ? { deployment } : {}),
    };
    return {
      provider,
      endpoint,
      model,
      deployment,
      has_api_key,
      profiles,
    };
  }
  const anySavedKey = Boolean(raw.has_api_key) || profiles[AZURE_MAI_MODEL].has_api_key || profiles[AZURE_MAI_STREAMING_MODEL].has_api_key;
  return {
    provider,
    endpoint: typeof raw.endpoint === "string" ? raw.endpoint : "",
    model: null,
    deployment: "",
    has_api_key: anySavedKey,
    profiles,
  };
}

export function selectAzureMaiModel(speech: SpeechPreferences, nextModel: AzureMaiModel): SpeechPreferences {
  const normalized = normalizeSpeechPreferences(speech);
  const profiles = normalizeSpeechProfiles(normalized);
  if (normalized.provider === "azure_mai" && isAzureMaiModel(normalized.model)) {
    profiles[normalized.model] = {
      ...profiles[normalized.model],
      endpoint: normalized.endpoint,
      ...(normalized.model === AZURE_MAI_STREAMING_MODEL ? { deployment: normalized.deployment ?? "" } : {}),
    };
  }
  const target = profiles[nextModel];
  return {
    provider: "azure_mai",
    model: nextModel,
    endpoint: target.endpoint,
    deployment: nextModel === AZURE_MAI_STREAMING_MODEL ? target.deployment ?? AZURE_MAI_DEFAULT_DEPLOYMENT : "",
    has_api_key: target.has_api_key,
    profiles,
  };
}

export function updateAzureMaiProfileField(
  speech: SpeechPreferences,
  model: AzureMaiModel,
  patch: { endpoint?: string; deployment?: string },
): SpeechPreferences {
  const normalized = normalizeSpeechPreferences(speech);
  const profiles = normalizeSpeechProfiles(normalized);
  const updatedProfile: SpeechProfile = {
    ...profiles[model],
    ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint } : {}),
    ...(model === AZURE_MAI_STREAMING_MODEL && patch.deployment !== undefined ? { deployment: patch.deployment } : {}),
  };
  profiles[model] = updatedProfile;
  return {
    ...normalized,
    ...(normalized.provider === "azure_mai" && normalized.model === model
      ? {
          endpoint: updatedProfile.endpoint,
          deployment: model === AZURE_MAI_STREAMING_MODEL ? updatedProfile.deployment ?? "" : "",
        }
      : {}),
    profiles,
  };
}

export function isSpeechConfigured(
  speech?: SpeechPreferences | null,
  env: SpeechEnvironment = DEFAULT_SPEECH_ENV,
): boolean {
  if (!speech || speech.provider === "none") return false;
  if (speech.provider === "apple_speech") {
    return env.isMac && env.isDesktop;
  }
  if (speech.provider === "azure_mai") {
    const streaming = speech.model === AZURE_MAI_STREAMING_MODEL;
    if (validateSpeechEndpoint(speech.endpoint, streaming) !== null) return false;
    if (streaming && validateSpeechDeployment(speech.deployment) !== null) return false;
    return speech.has_api_key;
  }
  return false;
}

export function validateSpeechEndpoint(endpoint: string, allowWebsocket = false): string | null {
  const cleaned = endpoint.trim();
  if (!cleaned) return "Enter an endpoint URL for Azure Speech / MAI.";
  if (CONTROL_OR_SPACE_RE.test(cleaned)) {
    return "The speech endpoint URL must not contain spaces or control characters.";
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return allowWebsocket
      ? "Enter a valid HTTPS or WSS endpoint URL for Azure Speech / MAI."
      : "Enter a valid HTTPS endpoint URL for Azure Speech / MAI.";
  }
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const allowedSchemes = allowWebsocket ? ["https:", "http:", "wss:", "ws:"] : ["https:", "http:"];
  if (!allowedSchemes.includes(scheme)) {
    return allowWebsocket
      ? "The speech endpoint URL must start with https:// or wss://."
      : "The speech endpoint URL must start with https://.";
  }
  if (!host) {
    return "The speech endpoint URL must include a host name.";
  }
  if (parsed.username || parsed.password) {
    return "The speech endpoint URL must not include a user name or password.";
  }
  if ((scheme === "http:" || scheme === "ws:") && !LOOPBACK_HOSTS.has(host)) {
    return allowWebsocket
      ? "The speech endpoint URL must use https:// or wss://."
      : "The speech endpoint URL must use https://.";
  }
  return null;
}

export function validateSpeechDeployment(deployment?: string | null): string | null {
  if (deployment == null) return null;
  const cleaned = deployment.trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_DEPLOYMENT_CHARS) {
    return `The Foundry deployment name must be at most ${MAX_DEPLOYMENT_CHARS} characters.`;
  }
  if (CONTROL_OR_SPACE_RE.test(cleaned)) {
    return "The Foundry deployment name must not contain spaces or control characters.";
  }
  return null;
}

// Non-blocking guidance when the entered host looks meant for the other Azure model.
export function speechEndpointWarning(model: string | null | undefined, endpoint: string): string | null {
  const cleaned = endpoint.trim();
  if (!cleaned) return null;
  let host: string;
  try {
    host = new URL(cleaned).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || LOOPBACK_HOSTS.has(host)) return null;
  if (model === AZURE_MAI_STREAMING_MODEL) {
    if (host.endsWith(".stt.speech.microsoft.com") || host.endsWith(".api.cognitive.microsoft.com")) {
      return "MAI-Transcribe-2.0 Streaming requires a Microsoft Foundry endpoint (https://<resource>.services.ai.azure.com), not a regional Speech host.";
    }
  } else if (model === AZURE_MAI_MODEL) {
    if (host.endsWith(".services.ai.azure.com")) {
      return "MAI-Transcribe-2.5 normally uses an Azure Speech endpoint (https://<region>.api.cognitive.microsoft.com or *.cognitiveservices.azure.com), not a Foundry *.services.ai.azure.com host.";
    }
  }
  return null;
}

export function speechPreferenceChanges(
  savedRaw: SpeechPreferences | undefined,
  formRaw: SpeechPreferences | undefined,
  keyDraft: SpeechKeyDraft = EMPTY_SPEECH_KEY_DRAFT,
  env?: SpeechEnvironment,
  profileKeyDrafts?: SpeechProfileKeyDrafts,
): { patch: SpeechSavePatch | null; error: string | null } {
  const saved = normalizeSpeechPreferences(savedRaw);
  const form = normalizeSpeechPreferences(formRaw);

  if (!formRaw || !SPEECH_PROVIDERS.includes(formRaw.provider)) {
    return { patch: null, error: "Select a valid speech-to-text provider." };
  }

  const savedProfiles = normalizeSpeechProfiles(saved);
  const formProfiles = normalizeSpeechProfiles(form);

  if (formRaw.provider === "azure_mai") {
    const rawModel = formRaw.model;
    if (rawModel !== null && rawModel !== undefined && rawModel !== "" && !isAzureMaiModel(rawModel)) {
      return {
        patch: null,
        error: `Azure Speech / MAI supports only ${AZURE_MAI_MODEL} or ${AZURE_MAI_STREAMING_MODEL}.`,
      };
    }
  }

  const activeModel: AzureMaiModel | null =
    form.provider === "azure_mai" ? (isAzureMaiModel(form.model) ? form.model : AZURE_MAI_MODEL) : null;

  const keyFor = (model: AzureMaiModel): SpeechKeyDraft => {
    if (profileKeyDrafts && profileKeyDrafts[model]) {
      return profileKeyDrafts[model]!;
    }
    if (activeModel === model) {
      return keyDraft;
    }
    return EMPTY_SPEECH_KEY_DRAFT;
  };

  // Compute any changes to the non-active profile only when the caller passed
  // explicit `profiles` or per-profile key drafts (flat callers leave inactive profiles untouched).
  const hasExplicitFormProfiles = Boolean(formRaw.profiles && typeof formRaw.profiles === "object");
  const inactiveProfilePatches: Partial<Record<AzureMaiModel, SpeechProfileSavePatch>> = {};
  for (const m of AZURE_MAI_MODELS) {
    if (m === activeModel) continue;
    const sp = savedProfiles[m];
    const fp = hasExplicitFormProfiles ? formProfiles[m] : sp;
    const kd = keyFor(m);
    const epTrim = fp.endpoint.trim();
    const savedEpTrim = sp.endpoint.trim();
    const depTrim = m === AZURE_MAI_STREAMING_MODEL ? (fp.deployment ?? "").trim() || AZURE_MAI_DEFAULT_DEPLOYMENT : "";
    const savedDepTrim =
      m === AZURE_MAI_STREAMING_MODEL ? (sp.deployment ?? "").trim() || AZURE_MAI_DEFAULT_DEPLOYMENT : "";
    const keyTrim = kd.apiKey.trim();
    const clearing = kd.clearApiKey && !keyTrim && sp.has_api_key;
    const pPatch: SpeechProfileSavePatch = {};
    if (hasExplicitFormProfiles && epTrim !== savedEpTrim) {
      if (epTrim) {
        const epErr = validateSpeechEndpoint(epTrim, m === AZURE_MAI_STREAMING_MODEL);
        if (epErr) return { patch: null, error: epErr };
      }
      pPatch.endpoint = epTrim;
    }
    if (hasExplicitFormProfiles && m === AZURE_MAI_STREAMING_MODEL && depTrim !== savedDepTrim) {
      const depErr = validateSpeechDeployment(fp.deployment);
      if (depErr) return { patch: null, error: depErr };
      pPatch.deployment = depTrim;
    }
    if (keyTrim) {
      pPatch.api_key = keyTrim;
    } else if (clearing) {
      pPatch.api_key = "";
    }
    if (Object.keys(pPatch).length > 0) {
      inactiveProfilePatches[m] = pPatch;
    }
  }
  const hasInactiveProfileChanges = Object.keys(inactiveProfilePatches).length > 0;

  if (form.provider === "azure_mai" && activeModel !== null) {
    const isStreaming = activeModel === AZURE_MAI_STREAMING_MODEL;
    const savedProf = savedProfiles[activeModel];
    const kd = keyFor(activeModel);
    const trimmedEndpoint = form.endpoint.trim();
    const savedEndpoint = savedProf.endpoint.trim();
    const trimmedDeployment = isStreaming ? (form.deployment ?? "").trim() || AZURE_MAI_DEFAULT_DEPLOYMENT : "";
    const savedDeployment = isStreaming ? (savedProf.deployment ?? "").trim() || AZURE_MAI_DEFAULT_DEPLOYMENT : "";
    const trimmedKey = kd.apiKey.trim();
    const clearingKey = kd.clearApiKey && !trimmedKey && savedProf.has_api_key;
    const effectiveHasKey = Boolean(trimmedKey) || (savedProf.has_api_key && !clearingKey);

    const providerChanged = form.provider !== saved.provider;
    const modelChanged = activeModel !== saved.model;
    const endpointChanged = trimmedEndpoint !== savedEndpoint;
    const deploymentChanged = isStreaming && trimmedDeployment !== savedDeployment;
    const keyChanged = Boolean(trimmedKey) || clearingKey;

    if (!providerChanged && !modelChanged && !endpointChanged && !deploymentChanged && !keyChanged && !hasInactiveProfileChanges) {
      return { patch: null, error: null };
    }

    const endpointError = validateSpeechEndpoint(trimmedEndpoint, isStreaming);
    if (endpointError) return { patch: null, error: endpointError };
    if (isStreaming) {
      const depError = validateSpeechDeployment(form.deployment);
      if (depError) return { patch: null, error: depError };
    }
    if (!effectiveHasKey) {
      return { patch: null, error: "Enter an API key for Azure Speech / MAI." };
    }
    const patch: SpeechSavePatch = {
      provider: "azure_mai",
      endpoint: trimmedEndpoint,
      model: activeModel,
    };
    if (isStreaming) {
      patch.deployment = trimmedDeployment;
    }
    if (trimmedKey) {
      patch.api_key = trimmedKey;
    }
    if (hasInactiveProfileChanges) {
      patch.profiles = inactiveProfilePatches;
    }
    return { patch, error: null };
  }

  const trimmedKey = keyDraft.apiKey.trim();
  const clearingKey = keyDraft.clearApiKey && !trimmedKey && saved.has_api_key;
  const providerChanged = form.provider !== saved.provider;
  const keyChanged = Boolean(trimmedKey) || clearingKey;

  if (!providerChanged && !keyChanged && !hasInactiveProfileChanges) {
    return { patch: null, error: null };
  }

  if (form.provider === "apple_speech") {
    if (env && !env.isMac) {
      return { patch: null, error: "Apple Speech is available only on macOS." };
    }
    if (env && !env.isDesktop && providerChanged) {
      return { patch: null, error: "Apple Speech requires the macOS desktop app." };
    }
    const patch: SpeechSavePatch = { provider: "apple_speech" };
    if (trimmedKey) patch.api_key = trimmedKey;
    else if (clearingKey) patch.api_key = "";
    if (hasInactiveProfileChanges) patch.profiles = inactiveProfilePatches;
    return { patch, error: null };
  }

  // Provider is "none".
  const patch: SpeechSavePatch = { provider: "none" };
  if (trimmedKey) patch.api_key = trimmedKey;
  else if (clearingKey) patch.api_key = "";
  if (hasInactiveProfileChanges) patch.profiles = inactiveProfilePatches;
  return { patch, error: null };
}

// Normalize a transcript before insertion. Single-line `<input>` controls strip
// line breaks, so collapse whitespace runs to one space for those inputs.
export function normalizeTranscript(transcript: string, singleLine = false): string {
  const trimmed = transcript.trim();
  return singleLine ? trimmed.replace(/\s+/g, " ") : trimmed;
}

// Insert transcribed text at [selectionStart, selectionEnd] with natural
// spacing around adjacent words without duplicating whitespace or adding
// spaces before punctuation.
export function insertTranscript(
  value: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
  transcript: string,
  singleLine = false,
): { text: string; caret: number } {
  const clean = normalizeTranscript(transcript, singleLine);
  const clampedStart =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(value.length, Math.trunc(selectionStart)))
      : value.length;
  const clampedEnd =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.max(clampedStart, Math.min(value.length, Math.trunc(selectionEnd)))
      : clampedStart;

  if (!clean) {
    return { text: value, caret: clampedEnd };
  }

  const before = value.slice(0, clampedStart);
  const after = value.slice(clampedEnd);

  const needsLeadingSpace = before.length > 0 && !/[\s(\[{"']$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^[\s.,!?;:)\]}"']/.test(after);

  const prefix = needsLeadingSpace ? " " : "";
  const suffix = needsTrailingSpace ? " " : "";
  const text = before + prefix + clean + suffix + after;
  const caret = before.length + prefix.length + clean.length;
  return { text, caret };
}

// Track live streaming dictation anchored to the original text and selection.
// Every partial or final update recomputes from `baseText` so earlier word
// revisions never duplicate text and Cancel restores `baseText` cleanly.
export interface StreamDraftState {
  baseText: string;
  selectionStart: number;
  selectionEnd: number;
  singleLine: boolean;
  lastAppliedText: string;
}

export function createStreamDraft(
  baseText: string,
  selectionStart: number | null | undefined,
  selectionEnd: number | null | undefined,
  singleLine: boolean,
): StreamDraftState {
  const start =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(baseText.length, Math.trunc(selectionStart)))
      : baseText.length;
  const end =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.max(start, Math.min(baseText.length, Math.trunc(selectionEnd)))
      : start;
  return {
    baseText,
    selectionStart: start,
    selectionEnd: end,
    singleLine,
    lastAppliedText: baseText,
  };
}

export function applyStreamPartial(
  draft: StreamDraftState,
  currentValue: string,
  partialTranscript: string,
): { draft: StreamDraftState; text: string; caret: number } | null {
  // Do not overwrite manual edits made while streaming.
  if (currentValue !== draft.lastAppliedText) return null;
  const clean = normalizeTranscript(partialTranscript, draft.singleLine);
  if (!clean) return null;
  const inserted = insertTranscript(
    draft.baseText,
    draft.selectionStart,
    draft.selectionEnd,
    clean,
    draft.singleLine,
  );
  return {
    draft: { ...draft, lastAppliedText: inserted.text },
    text: inserted.text,
    caret: inserted.caret,
  };
}

export type StreamFinalizeDecision =
  | { kind: "replace"; text: string; caret: number; notice: "no_speech" | null }
  | { kind: "keep_user_edit"; notice: "edited" }
  | { kind: "noop"; notice: "no_speech" | null };

// Decide the final text update when a live speech stream stops.
// Never duplicates streamed words if the user manually edited the text box
// after live words were already inserted.
export function finalizeStreamDraft(
  draft: StreamDraftState,
  currentValue: string,
  finalTranscript: string,
  liveSelectionStart: number | null | undefined,
  liveSelectionEnd: number | null | undefined,
): StreamFinalizeDecision {
  const clean = normalizeTranscript(finalTranscript, draft.singleLine);
  if (!clean) {
    if (currentValue === draft.lastAppliedText && draft.lastAppliedText !== draft.baseText) {
      return { kind: "replace", text: draft.baseText, caret: draft.selectionEnd, notice: "no_speech" };
    }
    return { kind: "noop", notice: "no_speech" };
  }

  if (currentValue === draft.lastAppliedText) {
    const inserted = insertTranscript(
      draft.baseText,
      draft.selectionStart,
      draft.selectionEnd,
      clean,
      draft.singleLine,
    );
    if (inserted.text === currentValue) {
      return { kind: "noop", notice: null };
    }
    return { kind: "replace", text: inserted.text, caret: inserted.caret, notice: null };
  }

  if (draft.lastAppliedText === draft.baseText) {
    // No streamed words had been written to the box yet; insert at the current caret.
    const inserted = insertTranscript(
      currentValue,
      liveSelectionStart,
      liveSelectionEnd,
      clean,
      draft.singleLine,
    );
    return { kind: "replace", text: inserted.text, caret: inserted.caret, notice: null };
  }

  // Both streamed words and user edits are already in the box; keep the user's text.
  return { kind: "keep_user_edit", notice: "edited" };
}

// Apply a brief linear fade-in (to suppress mic-open DC clicks) and pad the
// mono PCM buffer with clean leading and trailing silence so ASR VAD engines
// do not clip the first or last syllables.
export function prepareSpeechPcm(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
  leadSilenceMs = WAV_LEAD_SILENCE_MS,
  tailSilenceMs = WAV_TAIL_SILENCE_MS,
  fadeInMs = WAV_FADE_IN_MS,
): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return new Float32Array(0);
  const leadCount = Math.max(0, Math.round((sampleRate * leadSilenceMs) / 1000));
  const tailCount = Math.max(0, Math.round((sampleRate * tailSilenceMs) / 1000));
  const fadeCount = Math.min(samples.length, Math.max(0, Math.round((sampleRate * fadeInMs) / 1000)));
  const out = new Float32Array(leadCount + samples.length + tailCount);
  out.set(samples, leadCount);
  for (let i = 0; i < fadeCount; i++) {
    out[leadCount + i] *= i / fadeCount;
  }
  return out;
}

export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// Downsample mono Float32 PCM to targetSampleRate using box-filter averaging
// when reducing sample rate (e.g. 48 kHz / 44.1 kHz -> 16 kHz or 24 kHz), or
// linear interpolation if upsampling.
export function resampleMono(samples: Float32Array, inputSampleRate: number, targetSampleRate = TARGET_SAMPLE_RATE): Float32Array {
  if (samples.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Float32Array(0);
  }
  if (Math.round(inputSampleRate) === targetSampleRate) {
    return samples;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);

  if (ratio > 1) {
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j];
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = samples[Math.min(idx, samples.length - 1)];
      const b = samples[Math.min(idx + 1, samples.length - 1)];
      out[i] = a + (b - a) * frac;
    }
  }
  return out;
}

// Encode mono Float32 PCM samples ([-1, 1]) as raw 16-bit signed little-endian PCM bytes.
export function encodePcm16Bytes(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, pcm)), true);
  }
  return new Uint8Array(buffer);
}

// Encode mono Float32 PCM samples ([-1, 1]) as a standard 16-bit signed
// little-endian PCM RIFF/WAVE file.
export function encodeWavPcm16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM format chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, Math.max(-32768, Math.min(32767, pcm)), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Encode bytes as base64 without relying on Buffer or call-stack-limited apply.
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;

    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += has1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += has2 ? BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

export function formatRecordingDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}
