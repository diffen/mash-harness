// Synthesize short chimes with Web Audio for task completion and user input
// prompts. No DOM imports at module load, so `npm test` can test the player in Node.

export interface ChimeNote {
  frequency: number;
  offset: number;
  duration: number;
  gain: number;
  overtoneGain: number;
}

// A soft rising C-major triad (C5, E5, G5) with a quiet octave overtone.
export const CHIME_NOTES: readonly ChimeNote[] = [
  { frequency: 523.25, offset: 0.0, duration: 0.34, gain: 0.14, overtoneGain: 0.03 },
  { frequency: 659.25, offset: 0.085, duration: 0.38, gain: 0.15, overtoneGain: 0.03 },
  { frequency: 783.99, offset: 0.17, duration: 0.5, gain: 0.16, overtoneGain: 0.035 },
];

// Play a G4 tap followed by a lower D4 note when Mash needs user input.
export const INPUT_CHIME_NOTES: readonly ChimeNote[] = [
  { frequency: 392.0, offset: 0.0, duration: 0.11, gain: 0.10, overtoneGain: 0.02 },
  { frequency: 293.66, offset: 0.12, duration: 0.35, gain: 0.15, overtoneGain: 0.03 },
];

const START_DELAY_S = 0.01;
const ATTACK_S = 0.01;
const STOP_TAIL_S = 0.02;
const MIN_GAIN = 0.0001;
const RESUME_TIMEOUT_MS = 250;

export interface ChimeAudioParam {
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface ChimeGainNode {
  gain: ChimeAudioParam;
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface ChimeOscillatorNode {
  type: OscillatorType;
  frequency: ChimeAudioParam;
  onended: ((this: never, ev: never) => unknown) | null;
  connect(destination: unknown): unknown;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface ChimeAudioContext {
  readonly state: AudioContextState;
  readonly currentTime: number;
  readonly destination: unknown;
  createOscillator(): ChimeOscillatorNode;
  createGain(): ChimeGainNode;
  resume(): Promise<void>;
}

function playTone(ctx: ChimeAudioContext, frequency: number, start: number, duration: number, peakGain: number) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(MIN_GAIN, start);
  gain.gain.linearRampToValueAtTime(peakGain, start + ATTACK_S);
  gain.gain.exponentialRampToValueAtTime(MIN_GAIN, start + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    osc.disconnect();
    gain.disconnect();
  };
  osc.start(start);
  osc.stop(start + duration + STOP_TAIL_S);
}

export function scheduleChime(ctx: ChimeAudioContext, notes: readonly ChimeNote[] = CHIME_NOTES) {
  const base = ctx.currentTime + START_DELAY_S;
  for (const note of notes) {
    const start = base + note.offset;
    playTone(ctx, note.frequency, start, note.duration, note.gain);
    if (note.overtoneGain > 0) {
      playTone(ctx, note.frequency * 2, start, note.duration * 0.65, note.overtoneGain);
    }
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
  });
}

export interface ChimePlayer {
  unlock(): Promise<boolean>;
  play(notes?: readonly ChimeNote[]): Promise<boolean>;
}

export function createChimePlayer(
  createContext: () => ChimeAudioContext | null,
  options: { resumeTimeoutMs?: number } = {},
): ChimePlayer {
  const resumeTimeoutMs = options.resumeTimeoutMs ?? RESUME_TIMEOUT_MS;
  let context: ChimeAudioContext | null = null;

  function ensureContext(): ChimeAudioContext | null {
    if (context && context.state === "closed") context = null;
    if (!context) {
      try {
        context = createContext();
      } catch {
        return null;
      }
    }
    return context;
  }

  function isRunning(ctx: ChimeAudioContext): boolean {
    return ctx.state === "running";
  }

  function needsResume(ctx: ChimeAudioContext): boolean {
    return ctx.state !== "running" && ctx.state !== "closed";
  }

  return {
    async unlock(): Promise<boolean> {
      const ctx = ensureContext();
      if (!ctx) return false;
      if (isRunning(ctx)) return true;
      if (needsResume(ctx)) {
        try {
          await ctx.resume();
        } catch {
          return false;
        }
      }
      return isRunning(ctx);
    },

    async play(notes: readonly ChimeNote[] = CHIME_NOTES): Promise<boolean> {
      const ctx = ensureContext();
      if (!ctx) return false;
      if (needsResume(ctx)) {
        // Do not wait indefinitely for a user gesture, or a stale chime could play much later.
        await Promise.race([ctx.resume().catch(() => undefined), waitMs(resumeTimeoutMs)]);
      }
      if (!isRunning(ctx)) return false;
      try {
        scheduleChime(ctx, notes);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function defaultAudioContext(): ChimeAudioContext | null {
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  return Ctor ? new Ctor() : null;
}

const sharedPlayer = createChimePlayer(defaultAudioContext);
let unlockInstalled = false;

// Unlock Web Audio on user gestures so that a later background task completion
// can play the chime immediately, also after system sleep or audio device changes.
export function installChimeUnlock() {
  if (unlockInstalled || typeof window === "undefined") return;
  unlockInstalled = true;
  const onGesture = () => {
    void sharedPlayer.unlock();
  };
  window.addEventListener("pointerdown", onGesture, { capture: true, passive: true });
  window.addEventListener("keydown", onGesture, { capture: true, passive: true });
}

export function playCompletionChime(): Promise<boolean> {
  return sharedPlayer.play(CHIME_NOTES);
}

export function playInputChime(): Promise<boolean> {
  return sharedPlayer.play(INPUT_CHIME_NOTES);
}
