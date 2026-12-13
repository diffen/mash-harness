// Microphone recording via Web Audio API:
// - Full-audio mode: encodes 16 kHz mono 16-bit PCM WAV on Stop (for MAI-Transcribe-2.5).
// - Live streaming mode: emits resampled mono 16-bit PCM chunks (e.g. 24 kHz)
//   for MAI-Transcribe-2-Streaming while avoiding full-buffer retention.
// Ensures only one recording runs at a time and releases the microphone immediately
// when stopped or cancelled.

import {
  MAX_RECORDING_SECONDS,
  TARGET_SAMPLE_RATE,
  WAV_FADE_IN_MS,
  bytesToBase64,
  encodePcm16Bytes,
  encodeWavPcm16,
  mergeFloat32Chunks,
  prepareSpeechPcm,
  resampleMono,
} from "./speech";

export interface RecordedAudio {
  wavBase64: string;
  mimeType: "audio/wav";
  filename: "recording.wav";
  durationSeconds: number;
  sampleCount: number;
}

export interface AudioRecordingSession {
  stop(): Promise<RecordedAudio>;
  cancel(): void;
}

interface StartRecordingOptions {
  maxSeconds?: number;
  onAutoStop?: () => void;
  onPreempted?: () => void;
  // Optional live PCM16 chunk callback (base64-encoded mono 16-bit little-endian PCM).
  onPcmChunk?: (pcmBase64: string) => void;
  // Set false when streaming chunks live so full audio is not retained in memory.
  retainFullAudio?: boolean;
  // Target sample rate for resampled PCM/WAV output (defaults to 16 kHz).
  targetSampleRate?: number;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
// Wait for CoreAudio / WebKit to deliver the first live PCM frame before
// signaling that recording has started, with a bounded fallback timeout.
const FIRST_FRAME_TIMEOUT_MS = 1500;
// Capture a short tail after Stop is clicked so the final syllable is not cut off.
const STOP_TAIL_FLUSH_MS = 120;
// Emit live streaming chunks roughly every 100 ms.
const STREAM_CHUNK_MS = 100;
const STREAM_LEAD_SILENCE_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Track the single active recording session so starting a new dictation cleanly
// cancels any previous open microphone capture and notifies its UI.
let activeSession: { cancel: () => void; onPreempted?: () => void } | null = null;

function describeMicrophoneError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return IS_MAC
      ? "Microphone access was denied. Allow microphone access for mash in System Settings > Privacy & Security > Microphone."
      : "Microphone access was denied. Allow microphone access in your browser or system settings.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "The microphone is unavailable or in use by another app.";
  }
  if (err instanceof Error && err.message) {
    return `Cannot start microphone recording: ${err.message}`;
  }
  return "Cannot start microphone recording.";
}

async function openMicrophoneStream(): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone recording is not available in this environment.");
  }
  try {
    // Disable browser echo cancellation, noise suppression, and auto-gain control.
    // On macOS WebKit, enabling them activates CoreAudio Voice Processing I/O,
    // which takes ~0.5–1.5s to warm up and clips or ducks the first spoken words.
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "OverconstrainedError" || name === "TypeError") {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (fallbackErr) {
        throw new Error(describeMicrophoneError(fallbackErr));
      }
    }
    throw new Error(describeMicrophoneError(err));
  }
}

export async function startAudioRecording(options: StartRecordingOptions = {}): Promise<AudioRecordingSession> {
  if (activeSession) {
    const prev = activeSession;
    activeSession = null;
    prev.cancel();
    prev.onPreempted?.();
  }

  const stream = await openMicrophoneStream();
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  const AudioCtx = scope.AudioContext ?? scope.webkitAudioContext;
  if (!AudioCtx) {
    for (const track of stream.getTracks()) track.stop();
    throw new Error("Web Audio is not available in this environment.");
  }

  let ctx: AudioContext;
  try {
    ctx = new AudioCtx();
  } catch (err) {
    for (const track of stream.getTracks()) track.stop();
    throw new Error(describeMicrophoneError(err));
  }

  const retainFullAudio = options.retainFullAudio ?? true;
  const onPcmChunk = options.onPcmChunk;
  const targetSampleRate = options.targetSampleRate ?? TARGET_SAMPLE_RATE;

  const chunks: Float32Array[] = [];
  const streamPending: Float32Array[] = [];
  let streamPendingSamples = 0;
  let sentFirstStreamChunk = false;
  let totalStreamedSamples = 0;

  let source: MediaStreamAudioSourceNode | null = null;
  let captureNode: AudioNode | null = null;
  let sinkGain: GainNode | null = null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  let resolveFirstFrame: (() => void) | null = null;
  const firstFrameReady = new Promise<void>((resolve) => {
    resolveFirstFrame = resolve;
  });
  const markFirstFrame = () => {
    if (resolveFirstFrame) {
      const done = resolveFirstFrame;
      resolveFirstFrame = null;
      done();
    }
  };

  const inputSampleRate = ctx.sampleRate || 48_000;
  const streamBatchSamples = Math.max(256, Math.round((inputSampleRate * STREAM_CHUNK_MS) / 1000));

  const flushStreamPending = (force: boolean) => {
    if (!onPcmChunk || streamPendingSamples === 0) return;
    if (!force && streamPendingSamples < streamBatchSamples) return;
    const raw = mergeFloat32Chunks(streamPending);
    streamPending.length = 0;
    streamPendingSamples = 0;
    let resampled = resampleMono(raw, inputSampleRate, targetSampleRate);
    if (resampled.length === 0) return;
    if (!sentFirstStreamChunk) {
      sentFirstStreamChunk = true;
      resampled = prepareSpeechPcm(resampled, targetSampleRate, STREAM_LEAD_SILENCE_MS, 0, WAV_FADE_IN_MS);
    }
    totalStreamedSamples += resampled.length;
    const pcmBytes = encodePcm16Bytes(resampled);
    onPcmChunk(bytesToBase64(pcmBytes));
  };

  const handleFrame = (frame: Float32Array) => {
    if (closed || frame.length === 0) return;
    if (retainFullAudio) {
      chunks.push(frame);
    }
    if (onPcmChunk) {
      streamPending.push(frame);
      streamPendingSamples += frame.length;
      flushStreamPending(false);
    }
    markFirstFrame();
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    markFirstFrame();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeSession?.cancel === cancel) activeSession = null;
    try {
      captureNode?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      source?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      sinkGain?.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore stop errors.
      }
    }
    void ctx.close().catch(() => undefined);
  };

  const cancel = () => {
    chunks.length = 0;
    streamPending.length = 0;
    streamPendingSamples = 0;
    cleanup();
  };

  try {
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    source = ctx.createMediaStreamSource(stream);
    sinkGain = ctx.createGain();
    sinkGain.gain.value = 0;

    let workletReady = false;
    if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule("/pcm-recorder-worklet.js");
        const worklet = new AudioWorkletNode(ctx, "mash-pcm-recorder", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (!closed && event.data instanceof Float32Array && event.data.length > 0) {
            handleFrame(event.data);
          }
        };
        captureNode = worklet;
        workletReady = true;
      } catch {
        workletReady = false;
      }
    }

    if (!workletReady) {
      // Fallback when AudioWorklet cannot load.
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        if (closed) return;
        const channel = event.inputBuffer.getChannelData(0);
        if (channel && channel.length > 0) {
          handleFrame(new Float32Array(channel));
        }
      };
      captureNode = processor;
    }

    source.connect(captureNode!);
    captureNode!.connect(sinkGain);
    sinkGain.connect(ctx.destination);

    // Wait until the audio pipeline actually delivers its first live PCM frame
    // so the UI never shows "Recording" early.
    await Promise.race([firstFrameReady, delay(FIRST_FRAME_TIMEOUT_MS)]);
  } catch (err) {
    cleanup();
    throw new Error(describeMicrophoneError(err));
  }

  activeSession = { cancel, onPreempted: options.onPreempted };
  const maxSeconds = options.maxSeconds ?? MAX_RECORDING_SECONDS;
  if (maxSeconds > 0 && options.onAutoStop) {
    timer = setTimeout(() => {
      if (!closed) options.onAutoStop?.();
    }, maxSeconds * 1000);
  }

  return {
    async stop(): Promise<RecordedAudio> {
      if (!closed) {
        await delay(STOP_TAIL_FLUSH_MS);
      }
      flushStreamPending(true);
      const captured = chunks.slice();
      chunks.length = 0;
      cleanup();
      if (!retainFullAudio) {
        return {
          wavBase64: "",
          mimeType: "audio/wav",
          filename: "recording.wav",
          durationSeconds: totalStreamedSamples / targetSampleRate,
          sampleCount: totalStreamedSamples,
        };
      }
      const merged = mergeFloat32Chunks(captured);
      if (merged.length === 0) {
        throw new Error("No audio was recorded.");
      }
      const resampled = resampleMono(merged, inputSampleRate, targetSampleRate);
      const padded = prepareSpeechPcm(resampled, targetSampleRate);
      const wavBytes = encodeWavPcm16(padded, targetSampleRate);
      return {
        wavBase64: bytesToBase64(wavBytes),
        mimeType: "audio/wav",
        filename: "recording.wav",
        durationSeconds: resampled.length / targetSampleRate,
        sampleCount: padded.length,
      };
    },
    cancel,
  };
}
