/**
 * The output experiment (2026-12-01): when this machine shows the "frames pile up on the way to
 * the sender" symptom, briefly change one thing at a time and record what that did, so each
 * occurrence in a real call answers "what makes it better" directly — instead of guessing from
 * correlations and waiting a week for the next measurement.
 *
 * The symptom (seen 2026-11-24 .. 30 on Windows Iris Xe / AMD and two 8GB M1 Macs): the camera
 * delivers frames (reading hardly waits for the next one), our worker is mostly idle, yet each
 * composited frame takes 47-80ms to hand to the sender instead of ~25, so fewer frames go out
 * than the camera is set to. The same machine without the background effect sends them all.
 *
 * Phases, 2s samples each:
 *   half   composite and send at half the camera's size (outputScale 0.5) — if the hand-over is
 *          the GPU work or the GPU->CPU read-back of our frames, it should get roughly 4x cheaper
 *   gap    back to normal, not measured (lets the previous change wash out)
 *   noseg  segmentation paused, the last matte reused — takes the segmenter's GPU work away
 * The first SETTLE samples of each measured phase are dropped (the change takes a moment). The
 * baseline is the symptom samples just before the start. Each change lasts 20s; the cut-out is a
 * little softer (half) or stops following movement (noseg) meanwhile — agreed 2026-12-01.
 *
 * Ended early (and recorded as such) if the window is hidden, the camera or effect goes off,
 * photo mode starts, or the governor applies a step. While it runs the governor doesn't judge the
 * background's own numbers (the experiment moves them) — see LoadSample.bgExperiment.
 */

import type { LoadSample } from './governorPolicy';

export const OUTPUT_EXPERIMENT = {
  /** Symptom samples in a row before starting (30s). */
  triggerSamples: 15,
  /** Camera frames read below this share of the camera's frame rate... */
  fpsRatio: 0.85,
  /** ...while reading waited less than this for the camera (it had frames ready), ms/s... */
  inputWaitMaxMsPerSec: 500,
  /** ...and writing to the sender took at least this, ms/s. */
  writeMinMsPerSec: 700,
  phaseSamples: 10,
  settleSamples: 2,
  gapSamples: 3,
  baselineSamples: 5,
  /** Not again sooner than this after one ended, nor more than this many per call. */
  cooldownMs: 10 * 60_000,
  maxPerCall: 3,
};

export type ExperimentSetting = { outputScale?: number; segmentPaused?: boolean };
type Phase = 'half' | 'gap' | 'noseg';
const PHASE_SETTING: Record<Phase, ExperimentSetting> = {
  half: { outputScale: 0.5 },
  gap: {},
  noseg: { segmentPaused: true },
};
const NEXT: Record<Phase, Phase | null> = { half: 'gap', gap: 'noseg', noseg: null };

/** What one sample says about the hand-over (all optional: not every browser reports all). */
export interface ExperimentMetrics {
  /** Camera frames read / fed to the sender / sent, per second. */
  inFps?: number;
  fedFps?: number;
  sentFps?: number;
  /** Reading waited for the camera / writing to the sender took, ms/s. */
  inputWait?: number;
  write?: number;
  /** Write time per frame, ms. */
  writePerFrame?: number;
  /** GPU waits after compositing / segmenting, read-back, output frame creation, ms. */
  gpuComposite?: number;
  gpuSegment?: number;
  readback?: number;
  frameCreate?: number;
  /** The independent GPU probe, ms. */
  gpuProbe?: number;
  /** Encode ms per frame (tallest layer) and the tallest layer sent, px. */
  encodeMs?: number;
  sentHeight?: number;
}

export function metricsOf(s: LoadSample): ExperimentMetrics {
  const inFps = s.cameraIn?.fps;
  const write = s.cameraIn?.writeMsPerSec;
  return {
    inFps,
    fedFps: s.cameraSend?.sourceFps,
    sentFps: s.cameraSend?.fps,
    inputWait: s.cameraIn?.inputWaitMsPerSec,
    write,
    writePerFrame: write !== undefined && inFps ? write / inFps : undefined,
    gpuComposite: s.bgGpu?.compositeWaitMs,
    gpuSegment: s.bgGpu?.segmenterWaitMs,
    readback: s.bgGpu?.readbackMs,
    frameCreate: s.bgGpu?.frameCreateMs,
    gpuProbe: s.gpuProbe?.msAvg,
    encodeMs: s.cameraSend?.encodeMs,
    sentHeight: s.cameraSend?.height,
  };
}

function average(list: ExperimentMetrics[]): ExperimentMetrics & { n: number } {
  const out: Record<string, number> = { n: list.length };
  const keys = new Set(list.flatMap((m) => Object.keys(m)));
  for (const key of keys) {
    const values = list.map((m) => m[key as keyof ExperimentMetrics]).filter((v): v is number => typeof v === 'number');
    if (values.length) out[key] = Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10;
  }
  return out as unknown as ExperimentMetrics & { n: number };
}

/** The background is running where the experiment can run, and isn't in a state it would disturb. */
export function experimentEligible(s: LoadSample): boolean {
  return s.visible && s.cameraOn && s.bgActive && !s.photo;
}

export function hasOutputSymptom(s: LoadSample, T = OUTPUT_EXPERIMENT): boolean {
  const c = s.cameraIn;
  if (!experimentEligible(s) || !c || c.fps === undefined || !c.captureFps) return false;
  if (c.inputWaitMsPerSec === undefined || c.writeMsPerSec === undefined) return false;
  return c.fps < c.captureFps * T.fpsRatio && c.inputWaitMsPerSec < T.inputWaitMaxMsPerSec && c.writeMsPerSec >= T.writeMinMsPerSec;
}

export interface ExperimentStep {
  /** A setting to apply now (null: back to normal); undefined: leave it. */
  apply?: ExperimentSetting | null;
  /** Telemetry to record, if any. */
  event?: { type: 'output-experiment'; data: Record<string, unknown> };
}

export class OutputExperiment {
  private streak = 0;
  private recent: ExperimentMetrics[] = [];
  private runs = 0;
  private endedAt: number | null = null;
  private phase: Phase | null = null;
  private phaseIndex = 0;
  private baseline: ExperimentMetrics[] = [];
  private collected: Partial<Record<Phase, ExperimentMetrics[]>> = {};
  private startedAt = 0;

  private readonly T: typeof OUTPUT_EXPERIMENT;

  constructor(thresholds = OUTPUT_EXPERIMENT) {
    this.T = thresholds;
  }

  /** A change is in effect right now (set on the sample before it's judged). */
  get running() {
    return this.phase !== null;
  }

  /** The phase the coming sample is measured in, for the telemetry sample. */
  get phaseLabel(): string | undefined {
    return this.phase ?? undefined;
  }

  /**
   * After each sample. `actionApplied`: the governor applied a step for this sample. `canRun`: the
   * processor can take the experiment (the worker pipeline).
   */
  step(sample: LoadSample, now: number, actionApplied: boolean, canRun: boolean): ExperimentStep {
    const T = this.T;
    if (this.phase !== null) {
      if (!experimentEligible(sample) || actionApplied || !canRun) {
        const reason = actionApplied ? 'governor-step' : !canRun ? 'no-worker' : !sample.visible ? 'hidden' : sample.photo ? 'photo' : 'effect-off';
        return this.finish(now, reason);
      }
      if (this.phase !== 'gap' && this.phaseIndex >= T.settleSamples) {
        (this.collected[this.phase] ??= []).push(metricsOf(sample));
      }
      this.phaseIndex += 1;
      const length = this.phase === 'gap' ? T.gapSamples : T.phaseSamples;
      if (this.phaseIndex < length) return {};
      const next = NEXT[this.phase];
      if (next === null) return this.finish(now, null);
      this.phase = next;
      this.phaseIndex = 0;
      return { apply: PHASE_SETTING[next] };
    }

    if (hasOutputSymptom(sample, T)) {
      this.streak += 1;
      this.recent = [...this.recent, metricsOf(sample)].slice(-T.baselineSamples);
    } else {
      this.streak = 0;
      this.recent = [];
    }
    const cooled = this.endedAt === null || now - this.endedAt >= T.cooldownMs;
    if (this.streak >= T.triggerSamples && cooled && this.runs < T.maxPerCall && canRun) {
      this.runs += 1;
      this.baseline = this.recent;
      this.collected = {};
      this.phase = 'half';
      this.phaseIndex = 0;
      this.startedAt = now;
      this.streak = 0;
      return { apply: PHASE_SETTING.half };
    }
    return {};
  }

  /** Ends whatever is running (call end, effect rebuilt): back to normal, nothing recorded. */
  reset() {
    const wasRunning = this.phase !== null;
    this.phase = null;
    this.streak = 0;
    this.recent = [];
    return wasRunning;
  }

  private finish(now: number, aborted: string | null): ExperimentStep {
    const phases: Record<string, unknown> = { base: average(this.baseline) };
    for (const [phase, list] of Object.entries(this.collected)) if (list?.length) phases[phase] = average(list);
    const event = {
      type: 'output-experiment' as const,
      data: { run: this.runs, ms: Math.round(now - this.startedAt), aborted: aborted ?? undefined, ...phases },
    };
    this.phase = null;
    this.endedAt = now;
    this.recent = [];
    return { apply: null, event };
  }
}
