// Speech-to-text helpers: configuration validation, transcript insertion, and
// 16 kHz mono 16-bit PCM WAV encoding. No runtime DOM imports, so `npm test`
// can run all logic directly in Node.

import type { SpeechPreferences, SpeechProvider, SpeechSavePatch } from "./types";

export const SPEECH_PROVIDERS: readonly SpeechProvider[] = ["none", "apple_speech", "azure_mai"];
export const AZURE_MAI_MODEL = "MAI-Transcribe-2.5";
export const TARGET_SAMPLE_RATE = 16_000;
export const MAX_RECORDING_SECONDS = 300; // 5 minutes (~9.6 MB as 16 kHz mono 16-bit WAV)
export const APPLE_SERVER_MAX_RECORDING_SECONDS = 60; // Apple limits server-based recognition to ~1 minute
export const WAV_LEAD_SILENCE_MS = 250;
export const WAV_TAIL_SILENCE_MS = 250;
export const WAV_FADE_IN_MS = 10;

export function recordingLimitSeconds(provider: SpeechProvider, appleOnDevice?: boolean): number {
  if (provider === "apple_speech" && appleOnDevice === false) {
    return APPLE_SERVER_MAX_RECORDING_SECONDS;
  }
  return MAX_RECORDING_SECONDS;
}

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  provider: "none",
  endpoint: "",
  model: null,
  has_api_key: false,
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

export const EMPTY_SPEECH_KEY_DRAFT: SpeechKeyDraft = {
  apiKey: "",
  clearApiKey: false,
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;

export function normalizeSpeechPreferences(raw?: SpeechPreferences | null): SpeechPreferences {
  if (!raw || !SPEECH_PROVIDERS.includes(raw.provider)) {
    return { ...DEFAULT_SPEECH_PREFERENCES };
  }
  const provider = raw.provider;
  return {
    provider,
    endpoint: typeof raw.endpoint === "string" ? raw.endpoint : "",
    model: provider === "azure_mai" ? AZURE_MAI_MODEL : null,
    has_api_key: Boolean(raw.has_api_key),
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
    return validateSpeechEndpoint(speech.endpoint) === null && speech.has_api_key;
  }
  return false;
}

export function validateSpeechEndpoint(endpoint: string): string | null {
  const cleaned = endpoint.trim();
  if (!cleaned) return "Enter an endpoint URL for Azure Speech / MAI.";
  if (CONTROL_OR_SPACE_RE.test(cleaned)) {
    return "The speech endpoint URL must not contain spaces or control characters.";
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return "Enter a valid HTTPS endpoint URL for Azure Speech / MAI.";
  }
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  if (scheme !== "https:" && scheme !== "http:") {
    return "The speech endpoint URL must start with https://.";
  }
  if (!host) {
    return "The speech endpoint URL must include a host name.";
  }
  if (parsed.username || parsed.password) {
    return "The speech endpoint URL must not include a user name or password.";
  }
  if (scheme === "http:" && !LOOPBACK_HOSTS.has(host)) {
    return "The speech endpoint URL must use https://.";
  }
  return null;
}

export function speechPreferenceChanges(
  savedRaw: SpeechPreferences | undefined,
  formRaw: SpeechPreferences | undefined,
  keyDraft: SpeechKeyDraft = EMPTY_SPEECH_KEY_DRAFT,
  env?: SpeechEnvironment,
): { patch: SpeechSavePatch | null; error: string | null } {
  const saved = normalizeSpeechPreferences(savedRaw);
  const form = normalizeSpeechPreferences(formRaw);

  if (!formRaw || !SPEECH_PROVIDERS.includes(formRaw.provider)) {
    return { patch: null, error: "Select a valid speech-to-text provider." };
  }

  const trimmedEndpoint = form.endpoint.trim();
  const trimmedSavedEndpoint = saved.endpoint.trim();
  const trimmedKey = keyDraft.apiKey.trim();
  const clearingKey = keyDraft.clearApiKey && !trimmedKey && saved.has_api_key;
  const effectiveHasKey = Boolean(trimmedKey) || (saved.has_api_key && !clearingKey);

  const providerChanged = form.provider !== saved.provider;
  const endpointChanged = trimmedEndpoint !== trimmedSavedEndpoint;
  const keyChanged = Boolean(trimmedKey) || clearingKey;
  const modelChanged = formRaw.provider === "azure_mai" && formRaw.model !== null && formRaw.model !== "" && formRaw.model !== AZURE_MAI_MODEL;

  if (modelChanged) {
    return { patch: null, error: `Azure Speech / MAI supports only the ${AZURE_MAI_MODEL} model.` };
  }

  if (!providerChanged && !endpointChanged && !keyChanged) {
    return { patch: null, error: null };
  }

  if (form.provider === "azure_mai") {
    const endpointError = validateSpeechEndpoint(trimmedEndpoint);
    if (endpointError) return { patch: null, error: endpointError };
    if (!effectiveHasKey) {
      return { patch: null, error: "Enter an API key for Azure Speech / MAI." };
    }
    const patch: SpeechSavePatch = {
      provider: "azure_mai",
      endpoint: trimmedEndpoint,
      model: AZURE_MAI_MODEL,
    };
    if (trimmedKey) patch.api_key = trimmedKey;
    return { patch, error: null };
  }

  if (form.provider === "apple_speech") {
    if (env && !env.isMac) {
      return { patch: null, error: "Apple Speech is available only on macOS." };
    }
    if (env && !env.isDesktop && providerChanged) {
      return { patch: null, error: "Apple Speech requires the macOS desktop app." };
    }
    if (endpointChanged && trimmedEndpoint) {
      const endpointError = validateSpeechEndpoint(trimmedEndpoint);
      if (endpointError) return { patch: null, error: endpointError };
    }
    const patch: SpeechSavePatch = { provider: "apple_speech" };
    if (endpointChanged) patch.endpoint = trimmedEndpoint;
    if (trimmedKey) patch.api_key = trimmedKey;
    else if (clearingKey) patch.api_key = "";
    return { patch, error: null };
  }

  // Provider is "none".
  if (endpointChanged && trimmedEndpoint) {
    const endpointError = validateSpeechEndpoint(trimmedEndpoint);
    if (endpointError) return { patch: null, error: endpointError };
  }
  const patch: SpeechSavePatch = { provider: "none" };
  if (endpointChanged) patch.endpoint = trimmedEndpoint;
  if (trimmedKey) patch.api_key = trimmedKey;
  else if (clearingKey) patch.api_key = "";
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

// Decide the final text update when a live Apple Speech stream stops.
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
// when reducing sample rate (e.g. 48 kHz / 44.1 kHz -> 16 kHz), or linear
// interpolation if upsampling.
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
