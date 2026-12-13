import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";
import {
  appendBackendSpeechStream,
  call,
  cancelAppleSpeechStream,
  cancelBackendSpeechStream,
  desktop,
  onBackendSpeech,
  onSpeechError,
  onSpeechPartial,
  startAppleSpeechStream,
  startBackendSpeechStream,
  stopAppleSpeechStream,
  stopBackendSpeechStream,
} from "../lib/backend";
import { startAudioRecording, type AudioRecordingSession } from "../lib/audioRecorder";
import {
  APPLE_SERVER_MAX_RECORDING_SECONDS,
  MAX_RECORDING_SECONDS,
  applyStreamPartial,
  createStreamDraft,
  finalizeStreamDraft,
  formatRecordingDuration,
  insertTranscript,
  isSpeechConfigured,
  isStreamingSpeechConfig,
  normalizeTranscript,
  recordingLimitSeconds,
  type StreamDraftState,
} from "../lib/speech";
import type { SpeechProvider, SpeechTranscribeResult } from "../lib/types";
import { useStore } from "../store";
import { IS_MAC } from "./PreferencesDialog";

type Phase = "idle" | "starting" | "recording" | "transcribing";

let nextStreamSessionId = 1;
let activeDictationCancel: (() => void) | null = null;

export interface DictateButtonProps {
  inputRef: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  value: string;
  onChange: (nextText: string) => void;
  disabled?: boolean;
  variant?: "labeled" | "icon";
  className?: string;
  onBusyChange?: (busy: boolean) => void;
}

export function DictateButton({
  inputRef,
  value,
  onChange,
  disabled = false,
  variant = "icon",
  className = "",
  onBusyChange,
}: DictateButtonProps) {
  const defaults = useStore((s) => s.defaults);
  const openPreferences = useStore((s) => s.openPreferences);
  const setToast = useStore((s) => s.setToast);

  const [phase, setPhase] = useState<Phase>("idle");
  const [elapsed, setElapsed] = useState(0);

  const sessionRef = useRef<AudioRecordingSession | null>(null);
  const streamSessionIdRef = useRef<number | null>(null);
  const backendStreamIdRef = useRef<string | null>(null);
  const backendOpenIdRef = useRef<string | null>(null);
  const backendAppendChainRef = useRef<Promise<void>>(Promise.resolve());
  const streamDraftRef = useRef<StreamDraftState | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamUnlistenRef = useRef<(() => void)[]>([]);
  const providerRef = useRef<SpeechProvider>("none");
  const maxSecondsRef = useRef<number>(MAX_RECORDING_SECONDS);
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const latestRef = useRef({ value, onChange });
  latestRef.current = { value, onChange };

  const configured = isSpeechConfigured(defaults?.speech, { isMac: IS_MAC, isDesktop: desktop });
  const busy = phase !== "idle";

  const reportBusy = useRef(onBusyChange);
  reportBusy.current = onBusyChange;
  useEffect(() => {
    if (!busy) return;
    reportBusy.current?.(true);
    return () => reportBusy.current?.(false);
  }, [busy]);

  // Restore caret after React applies the inserted or streamed transcript.
  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return;
    const caret = pendingCaretRef.current;
    pendingCaretRef.current = null;
    const el = inputRef.current;
    if (el && el.isConnected) {
      el.focus();
      try {
        el.setSelectionRange(caret, caret);
      } catch {
        // Ignore elements that do not support selection ranges.
      }
    }
  }, [value, inputRef]);

  // Update the recording timer while recording.
  useEffect(() => {
    if (phase !== "recording") {
      setElapsed(0);
      return;
    }
    const startedAt = Date.now();
    setElapsed(0);
    const interval = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => clearInterval(interval);
  }, [phase]);

  const clearStreamListeners = useCallback(() => {
    if (streamTimerRef.current !== null) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    const unlisteners = streamUnlistenRef.current;
    streamUnlistenRef.current = [];
    for (const unlisten of unlisteners) {
      try {
        unlisten();
      } catch {
        // Ignore teardown errors.
      }
    }
  }, []);

  const cancelRef = useRef<() => void>(() => undefined);

  const cancelRecording = useCallback(() => {
    requestSeqRef.current += 1;
    if (activeDictationCancel === cancelRef.current) {
      activeDictationCancel = null;
    }
    clearStreamListeners();

    const session = sessionRef.current;
    sessionRef.current = null;
    session?.cancel();

    const streamId = streamSessionIdRef.current;
    streamSessionIdRef.current = null;
    if (streamId !== null) {
      void cancelAppleSpeechStream(streamId);
    }

    const backendStreamId = backendStreamIdRef.current ?? backendOpenIdRef.current;
    backendStreamIdRef.current = null;
    backendOpenIdRef.current = null;
    if (backendStreamId !== null) {
      void cancelBackendSpeechStream(backendStreamId);
    }

    const draft = streamDraftRef.current;
    streamDraftRef.current = null;
    if (draft && latestRef.current.value === draft.lastAppliedText && draft.lastAppliedText !== draft.baseText) {
      pendingCaretRef.current = draft.selectionEnd;
      latestRef.current = { ...latestRef.current, value: draft.baseText };
      latestRef.current.onChange(draft.baseText);
    }

    if (mountedRef.current) setPhase("idle");
  }, [clearStreamListeners]);

  cancelRef.current = cancelRecording;

  // Cancel active recording on unmount or if the input becomes disabled/read-only.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      if (activeDictationCancel === cancelRef.current) {
        activeDictationCancel = null;
      }
      clearStreamListeners();
      const session = sessionRef.current;
      sessionRef.current = null;
      session?.cancel();
      const streamId = streamSessionIdRef.current;
      streamSessionIdRef.current = null;
      if (streamId !== null) {
        void cancelAppleSpeechStream(streamId);
      }
      const backendStreamId = backendStreamIdRef.current;
      backendStreamIdRef.current = null;
      if (backendStreamId !== null) {
        void cancelBackendSpeechStream(backendStreamId);
      }
      streamDraftRef.current = null;
    };
  }, [clearStreamListeners]);

  useEffect(() => {
    if (disabled && (phase === "starting" || phase === "recording")) {
      cancelRecording();
    }
  }, [disabled, phase, cancelRecording]);

  // Allow Escape to cancel while starting or recording.
  useEffect(() => {
    if (phase !== "starting" && phase !== "recording") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelRecording();
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [phase, cancelRecording]);

  const stopAndTranscribe = useCallback(
    async (autoStopped = false) => {
      const streamId = streamSessionIdRef.current;
      const backendStreamId = backendStreamIdRef.current;
      const session = sessionRef.current;
      if (streamId === null && backendStreamId === null && !session) return;

      if (activeDictationCancel === cancelRef.current) {
        activeDictationCancel = null;
      }
      clearStreamListeners();
      sessionRef.current = null;
      streamSessionIdRef.current = null;
      backendStreamIdRef.current = null;

      const draft = streamDraftRef.current;
      streamDraftRef.current = null;

      const seq = ++requestSeqRef.current;
      setPhase("transcribing");
      try {
        let result: SpeechTranscribeResult;
        if (streamId !== null) {
          result = await stopAppleSpeechStream(streamId);
        } else if (backendStreamId !== null) {
          if (session) {
            await session.stop();
          }
          await backendAppendChainRef.current.catch(() => undefined);
          if (backendOpenIdRef.current === backendStreamId) {
            backendOpenIdRef.current = null;
          }
          if (!mountedRef.current || requestSeqRef.current !== seq) return;
          result = await stopBackendSpeechStream(backendStreamId);
        } else {
          const recorded = await session!.stop();
          if (!mountedRef.current || requestSeqRef.current !== seq) return;
          result = await call<SpeechTranscribeResult>("speech.transcribe", {
            audio: recorded.wavBase64,
            mime_type: recorded.mimeType,
            filename: recorded.filename,
          });
        }
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        const el = inputRef.current;
        const singleLine = el instanceof HTMLInputElement;
        const currentText = latestRef.current.value;
        const useLiveSelection = el !== null && document.activeElement === el && el.selectionStart !== null;
        const start = useLiveSelection ? el.selectionStart : selectionRef.current?.start;
        const end = useLiveSelection ? el.selectionEnd : selectionRef.current?.end;

        if (draft) {
          const decision = finalizeStreamDraft(draft, currentText, result.text ?? "", start, end);
          if (decision.kind === "replace") {
            pendingCaretRef.current = decision.caret;
            latestRef.current = { ...latestRef.current, value: decision.text };
            latestRef.current.onChange(decision.text);
          }
          if (decision.notice === "no_speech") {
            setToast(
              autoStopped
                ? "Recording reached the maximum length, and no speech was detected."
                : "No speech was detected.",
            );
            return;
          }
          if (decision.notice === "edited") {
            setToast("Dictation stopped updating the text after your edit.");
            return;
          }
        } else {
          const transcript = normalizeTranscript(result.text ?? "", singleLine);
          if (!transcript) {
            setToast(
              autoStopped
                ? "Recording reached the maximum length, and no speech was detected."
                : "No speech was detected.",
            );
            return;
          }
          const inserted = insertTranscript(currentText, start, end, transcript, singleLine);
          pendingCaretRef.current = inserted.caret;
          latestRef.current = { ...latestRef.current, value: inserted.text };
          latestRef.current.onChange(inserted.text);
        }

        if (autoStopped) {
          setToast(
            maxSecondsRef.current === APPLE_SERVER_MAX_RECORDING_SECONDS
              ? "Recording reached the 1-minute limit for server-based Apple Speech and was transcribed."
              : "Recording reached the 5-minute limit and was transcribed.",
          );
        }
      } catch (err) {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setToast((err as Error).message || "Speech transcription failed.");
      } finally {
        if (mountedRef.current && requestSeqRef.current === seq) {
          setPhase("idle");
        }
      }
    },
    [clearStreamListeners, inputRef, setToast],
  );

  const startRecording = useCallback(async () => {
    if (disabled || phase !== "idle") return;
    if (!configured) {
      openPreferences("speech");
      return;
    }

    // Cancel any earlier dictation running in another input box.
    if (activeDictationCancel && activeDictationCancel !== cancelRef.current) {
      const prevCancel = activeDictationCancel;
      activeDictationCancel = null;
      prevCancel();
    }

    const speechConfig = useStore.getState().defaults?.speech;
    const provider = speechConfig?.provider ?? "none";
    providerRef.current = provider;
    const el = inputRef.current;
    const singleLine = el instanceof HTMLInputElement;
    const start = el && el.selectionStart !== null ? el.selectionStart : latestRef.current.value.length;
    const end = el && el.selectionEnd !== null ? el.selectionEnd : start;
    selectionRef.current = { start, end };

    const seq = ++requestSeqRef.current;
    activeDictationCancel = cancelRef.current;
    setPhase("starting");

    if (provider === "apple_speech") {
      const sessionId = nextStreamSessionId++;
      streamSessionIdRef.current = sessionId;
      streamDraftRef.current = createStreamDraft(latestRef.current.value, start, end, singleLine);
      try {
        const [unlistenPartial, unlistenError] = await Promise.all([
          onSpeechPartial((event) => {
            if (event.session_id !== sessionId) return;
            if (!mountedRef.current || requestSeqRef.current !== seq) return;
            const draft = streamDraftRef.current;
            if (draft) {
              const applied = applyStreamPartial(draft, latestRef.current.value, event.text);
              if (applied) {
                streamDraftRef.current = applied.draft;
                pendingCaretRef.current = applied.caret;
                // Update latestRef immediately so back-to-back partials before the
                // next React render do not look like a manual user edit.
                latestRef.current = { ...latestRef.current, value: applied.text };
                latestRef.current.onChange(applied.text);
              }
            }
            if (event.is_final && streamSessionIdRef.current === sessionId) {
              void stopAndTranscribe(false);
            }
          }),
          onSpeechError((event) => {
            if (event.session_id !== sessionId) return;
            if (!mountedRef.current || requestSeqRef.current !== seq) return;
            clearStreamListeners();
            streamSessionIdRef.current = null;
            streamDraftRef.current = null;
            if (activeDictationCancel === cancelRef.current) {
              activeDictationCancel = null;
            }
            setPhase("idle");
            setToast(event.error || "Apple Speech Recognition failed.");
          }),
        ]);
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          unlistenPartial();
          unlistenError();
          return;
        }
        streamUnlistenRef.current = [unlistenPartial, unlistenError];

        const started = await startAppleSpeechStream(sessionId);
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          clearStreamListeners();
          void cancelAppleSpeechStream(sessionId);
          return;
        }

        const maxSeconds = recordingLimitSeconds(provider, started.on_device);
        maxSecondsRef.current = maxSeconds;
        streamTimerRef.current = setTimeout(() => {
          void stopAndTranscribe(true);
        }, maxSeconds * 1000);
        setPhase("recording");
      } catch (err) {
        clearStreamListeners();
        streamSessionIdRef.current = null;
        streamDraftRef.current = null;
        if (activeDictationCancel === cancelRef.current) {
          activeDictationCancel = null;
        }
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setPhase("idle");
        setToast((err as Error).message || "Cannot start Apple Speech Recognition.");
      }
      return;
    }

    if (isStreamingSpeechConfig(speechConfig)) {
      streamDraftRef.current = createStreamDraft(latestRef.current.value, start, end, singleLine);
      backendAppendChainRef.current = Promise.resolve();
      let openedStreamId: string | null = null;
      const unlistenBackend = onBackendSpeech((event) => {
        if (!openedStreamId || event.stream_id !== openedStreamId) return;
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        if (event.kind === "partial") {
          const draft = streamDraftRef.current;
          if (draft) {
            const applied = applyStreamPartial(draft, latestRef.current.value, event.text);
            if (applied) {
              streamDraftRef.current = applied.draft;
              pendingCaretRef.current = applied.caret;
              latestRef.current = { ...latestRef.current, value: applied.text };
              latestRef.current.onChange(applied.text);
            }
          }
        } else if (event.kind === "error") {
          clearStreamListeners();
          const sess = sessionRef.current;
          sessionRef.current = null;
          sess?.cancel();
          backendStreamIdRef.current = null;
          backendOpenIdRef.current = null;
          streamDraftRef.current = null;
          if (activeDictationCancel === cancelRef.current) {
            activeDictationCancel = null;
          }
          setPhase("idle");
          setToast(event.error || "Live speech transcription failed.");
        }
      });
      streamUnlistenRef.current = [unlistenBackend];

      try {
        const started = await startBackendSpeechStream();
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          clearStreamListeners();
          void cancelBackendSpeechStream(started.stream_id);
          return;
        }
        openedStreamId = started.stream_id;
        backendStreamIdRef.current = started.stream_id;
        backendOpenIdRef.current = started.stream_id;

        const maxSeconds = recordingLimitSeconds(provider);
        maxSecondsRef.current = maxSeconds;
        const activeId = started.stream_id;
        const session = await startAudioRecording({
          maxSeconds,
          retainFullAudio: false,
          targetSampleRate: started.sample_rate,
          onPcmChunk: (pcmBase64) => {
            if (backendOpenIdRef.current !== activeId) return;
            backendAppendChainRef.current = backendAppendChainRef.current
              .then(async () => {
                if (backendOpenIdRef.current !== activeId) return;
                await appendBackendSpeechStream(activeId, pcmBase64);
              })
              .catch(() => undefined);
          },
          onAutoStop: () => {
            void stopAndTranscribe(true);
          },
          onPreempted: () => {
            if (mountedRef.current) {
              sessionRef.current = null;
              setPhase("idle");
            }
          },
        });
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          session.cancel();
          clearStreamListeners();
          backendStreamIdRef.current = null;
          backendOpenIdRef.current = null;
          void cancelBackendSpeechStream(activeId);
          return;
        }
        sessionRef.current = session;
        setPhase("recording");
      } catch (err) {
        clearStreamListeners();
        if (openedStreamId) {
          backendStreamIdRef.current = null;
          backendOpenIdRef.current = null;
          void cancelBackendSpeechStream(openedStreamId);
        }
        streamDraftRef.current = null;
        if (activeDictationCancel === cancelRef.current) {
          activeDictationCancel = null;
        }
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setPhase("idle");
        setToast((err as Error).message || "Cannot start live speech transcription.");
      }
      return;
    }

    try {
      const maxSeconds = recordingLimitSeconds(provider);
      maxSecondsRef.current = maxSeconds;
      const session = await startAudioRecording({
        maxSeconds,
        onAutoStop: () => {
          void stopAndTranscribe(true);
        },
        onPreempted: () => {
          if (mountedRef.current) {
            sessionRef.current = null;
            setPhase("idle");
          }
        },
      });
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        session.cancel();
        return;
      }
      sessionRef.current = session;
      setPhase("recording");
    } catch (err) {
      if (activeDictationCancel === cancelRef.current) {
        activeDictationCancel = null;
      }
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setPhase("idle");
      setToast((err as Error).message || "Cannot start microphone recording.");
    }
  }, [clearStreamListeners, configured, disabled, inputRef, openPreferences, phase, setToast, stopAndTranscribe]);

  const keepFocus = (e: React.MouseEvent) => {
    // Keep keyboard focus and caret selection in the text box when clicking dictate controls.
    e.preventDefault();
  };

  if (phase === "recording") {
    const duration = formatRecordingDuration(elapsed);
    return (
      <span className={`inline-flex shrink-0 items-center gap-1 ${className}`}>
        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={() => void stopAndTranscribe(false)}
          aria-label={`Stop recording and transcribe (${duration})`}
          title="Stop recording and transcribe"
          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-block-soft px-2 text-[12px] font-medium text-block hover:opacity-90"
        >
          <span className="h-2 w-2 animate-pulse rounded-full bg-block" aria-hidden />
          <Square size={10} fill="currentColor" aria-hidden />
          <span className="font-mono text-[11px]">{duration}</span>
        </button>
        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={cancelRecording}
          aria-label="Cancel recording"
          title="Cancel recording (Escape)"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-sunk hover:text-ink"
        >
          <X size={14} aria-hidden />
        </button>
      </span>
    );
  }

  if (phase === "starting") {
    return (
      <span
        role="status"
        aria-label="Preparing microphone and speech recognition"
        title="Preparing microphone..."
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-muted ${className}`}
      >
        <Loader2 size={14} className="animate-spin" aria-hidden />
        {variant === "labeled" && <span>Starting...</span>}
      </span>
    );
  }

  if (phase === "transcribing") {
    return (
      <span
        role="status"
        aria-label="Transcribing speech"
        title="Transcribing speech..."
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-muted ${className}`}
      >
        <Loader2 size={14} className="animate-spin" aria-hidden />
        {variant === "labeled" && <span>Transcribing...</span>}
      </span>
    );
  }

  const label = configured ? "Dictate" : "Dictate (configure speech-to-text in Preferences)";
  const title = configured ? "Record speech to text" : "Configure speech-to-text in Preferences";

  if (variant === "labeled") {
    return (
      <button
        type="button"
        disabled={disabled || !defaults}
        aria-label={label}
        title={title}
        onMouseDown={keepFocus}
        onClick={() => void startRecording()}
        className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] font-medium text-muted hover:bg-sunk hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 ${className}`}
      >
        <Mic size={14} aria-hidden />
        <span>Dictate</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled || !defaults}
      aria-label={label}
      title={title}
      onMouseDown={keepFocus}
      onClick={() => void startRecording()}
      className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-sunk hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 ${className}`}
    >
      <Mic size={15} aria-hidden />
    </button>
  );
}
