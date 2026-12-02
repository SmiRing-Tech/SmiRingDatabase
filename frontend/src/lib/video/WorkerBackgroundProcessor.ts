import type { Track, TrackProcessor, VideoProcessorOptions } from 'livekit-client';
import {
  loadSegmentationModel,
  MediapipeBackgroundProcessor,
  MEDIAPIPE_BACKGROUND_DEFAULTS,
  MEDIAPIPE_WASM_BASE,
  MODEL_INVERT,
  type BackgroundMode,
  type MediapipeBackgroundOptions,
  type SegmentationQuality,
} from './MediapipeBackgroundProcessor';
import { MODEL_MASK_GRID, modelFor } from './matteStyle';
import type { CompositorRequest, CompositorResponse, CompositorSettings, CompositorStats } from './backgroundCompositor.worker';
import type { SegmenterLoadTimings, SegmenterRequest, SegmenterResponse } from './backgroundSegmenter.worker';
import { diagEvent, registerDiagProbe } from '../connectDiagnostics';
import { emitLoadSignal } from '../loadSignals';

/**
 * The background effect with all per-frame work off the main thread — the same effect as
 * MediapipeBackgroundProcessor (same shaders via BackgroundCompositor, same model files, same
 * options and callbacks), so callers can use either.
 *
 *   camera track ── MediaStreamTrackProcessor.readable ──▶ compositor worker ──▶ MediaStreamTrackGenerator
 *                                                              ▲ │  (processedTrack)
 *                                         mask (ImageBitmap)   │ ▼  frame (VideoFrame)
 *                                                          segmenter worker
 *
 * Why: on a slow machine the main-thread version froze the whole page for seconds every time a
 * model loaded (4.3s / 7.2s measured on a 2-core MacBook Air), and every quality change had to
 * blank the video while the old segmenter was torn down and a new one built. Here the page never
 * waits on the effect, and setQuality() builds and warms the new segmenter in its own worker
 * beside the running one before handing over — no black frames, no freeze. Measured on an M4:
 * 1.08-1.13x the main-thread cost, zero black frames across model swaps.
 *
 * Chrome/Edge hand the compositor a transferred MediaStreamTrackProcessor.readable /
 * MediaStreamTrackGenerator.writable (Chrome exposes those on the page). Safari 18+ has only the
 * standard, worker-only shape — the camera track itself is transferred to the compositor, which
 * builds MediaStreamTrackProcessor + VideoTrackGenerator there and sends the output track back.
 * That matters beyond freezes on Safari: its main-thread fallback (a hidden <video> drawn into a
 * canvas.captureStream()) stops when the tab is hidden, because Safari pauses both a soundless
 * video element and canvas capture streams in background tabs.
 *
 * If the workers can't start (Firefox, older Safari), init() quietly runs a
 * MediapipeBackgroundProcessor instead and disables this path for the rest of the page; if they
 * break later, it reports onPipelineFailure so the caller can rebuild (which then gets the
 * main-thread version).
 */

export type WorkerBackgroundOptions = MediapipeBackgroundOptions & {
  /**
   * The worker pipeline broke mid-call (a crashed worker, a lost GPU context). The published
   * video has stopped updating; the caller should rebuild the effect, which will then use the
   * main-thread processor — this path stays off for the rest of the page.
   */
  onPipelineFailure?: (reason: string) => void;
  /** Composite each frame with its own matte (backgroundCompositor.worker's header). */
  matteSync?: boolean;
  /** Photo mode: one frame per this many ms; 0 = off. */
  photoIntervalMs?: number;
};

/**
 * The window going to or from the background costs a few seconds of real but passing load (the
 * browser and OS redrawing). The slow-frame checks ignore that stretch, like the load governor's
 * switch grace: on 2026-11-19 this effect switched itself to 'balanced' on a 10-core Mac from
 * nothing but a window switch.
 */
const VISIBILITY_SWITCH_GRACE_MS = 10_000;
let lastVisibilityChangeAt = -Infinity;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    lastVisibilityChangeAt = performance.now();
  });
}
const inVisibilitySwitchGrace = () => performance.now() - lastVisibilityChangeAt < VISIBILITY_SWITCH_GRACE_MS;

/** Generous: on a slow machine a model load plus first inference took 4-7s on the main thread. */
const INIT_TIMEOUT_MS = 20_000;

// "Too slow" for the worker pipeline, judged on the compositor's once-a-second reports by how busy
// each worker's thread is (its time per second) and whether the frame rate is kept — not by time
// per frame, MediapipeBackgroundProcessor's measure: there everything runs on the page's thread,
// here the two workers run beside it. Time per frame also doubled when every frame sent got its own
// segmentation (2026-11-19/20) without the machine being any busier per segmentation: the old
// 20ms/frame line would have dropped machines at ~18ms per segmentation that keep 20fps easily.
// The busy line below falls where the old one did on de0addd (20/s at 35ms per segmentation ~= the
// old 10/s at ~36ms), so the same machines keep 'high'.
const PERF_SLOW_WINDOW_S = 5;
/** A worker thread busier than this over the window... */
const PERF_SLOW_BUSY = 0.7;
/** ...or the frame rate under this share of the expected one while a thread is busier than PERF_BUSY_FOR_FPS. */
const PERF_SLOW_FPS_RATIO = 0.8;
const PERF_BUSY_FOR_FPS = 0.5;
const PERF_SPIKE_WINDOW_S = 2;
/** Spike: a thread saturated and the frame rate far down, for the short window. */
const PERF_SPIKE_BUSY = 0.9;
const PERF_SPIKE_FPS_RATIO = 0.6;
const PERF_FAST_WINDOW_S = 8;
const PERF_FAST_AVG_MS = 6;
const PERF_FAST_MIN_FPS_RATIO = 0.85;
const STARVATION_WINDOW_MS = 5000;
const STARVATION_MIN_FPS_RATIO = 0.5;
const STARVATION_GRACE_MS = 10_000;

let disabledReason: string | null = null;

/** Turns the worker path off for the rest of the page (createBackgroundProcessor then picks the main thread). */
export function disableWorkerBackground(reason: string) {
  if (disabledReason) return;
  disabledReason = reason;
  console.warn('[bg-worker] worker pipeline disabled for this page:', reason);
  diagEvent('background-worker-disabled', { reason });
}

export function workerBackgroundDisabledReason() {
  return disabledReason;
}

/** Chrome/Edge: the stream APIs exist on the page, so the streams themselves are transferred. */
function pageHasTrackStreams() {
  return typeof MediaStreamTrackProcessor !== 'undefined' && typeof MediaStreamTrackGenerator !== 'undefined';
}

/**
 * Whether trying the worker pipeline is worthwhile. Without the page-side stream APIs this can't
 * know for sure — the worker-side ones (Safari 18+) are only visible from inside a worker — so
 * init() finds out by trying, and falls back to the main thread if the worker says no.
 */
export function supportsWorkerBackground(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function'
  );
}

/** How often 'track' mode checks the original camera track (see watchSourceTrack). */
const SOURCE_WATCH_MS = 250;

/** A clone of the camera track to transfer to the compositor ('track' mode; see the header). */
function cloneForWorker(track: MediaStreamTrack) {
  const clone = track.clone();
  clone.enabled = track.enabled;
  return clone;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

type SegmenterHandle = { worker: Worker; quality: SegmentationQuality };

type ResolvedOptions = Required<
  Omit<MediapipeBackgroundOptions, 'assetPaths' | 'forceModel' | 'invertMask' | 'onSustainedSlowFrames' | 'onSustainedFastFrames'>
> &
  WorkerBackgroundOptions;

export class WorkerBackgroundProcessor implements TrackProcessor<Track.Kind.Video> {
  /** Constant: the model changes in place (setQuality), so LiveKit must keep treating this as one processor. */
  readonly name = 'mediapipe-background-worker';

  processedTrack?: MediaStreamTrack;

  /** Where the last segmenter load spent its time (ms) — same shape as the main-thread processor's. */
  readonly loadTimings: MediapipeBackgroundProcessor['loadTimings'] = {};

  private options: ResolvedOptions;
  private currentQuality: SegmentationQuality;
  private compositor?: Worker;
  private segmenter?: SegmenterHandle;
  private sourceTrack?: MediaStreamTrack;
  private aspect = 16 / 9;
  /** The main-thread processor this runs instead when the workers couldn't start. */
  private fallback?: MediapipeBackgroundProcessor;
  private failedReason: string | null = null;
  private stopped = false;
  private swapChain: Promise<void> = Promise.resolve();
  private segmenterRestarted = false;
  private compositorStarted?: { resolve: (track?: MediaStreamTrack) => void; reject: (err: Error) => void };
  private compositorStopped?: () => void;
  private sourceWatch?: ReturnType<typeof setInterval>;

  private readyResolved = false;
  private readyWaiters: Array<() => void> = [];

  private loadedImageUrl?: string | null;
  private imageLoadToken = 0;

  private history: CompositorStats[] = [];
  private slowCallbackFired = false;
  private fastCallbackFired = false;
  private starvationTimer?: ReturnType<typeof setInterval>;
  private starvationFrames = 0;
  private starvationWindowStart = 0;
  private starvationMonitorStart = 0;

  private diag = { ...emptyTotals(), seconds: 0 };
  private unregisterDiagProbe?: () => void;

  constructor(options: WorkerBackgroundOptions = {}) {
    this.options = { ...MEDIAPIPE_BACKGROUND_DEFAULTS, ...options };
    this.currentQuality = this.options.quality;
  }

  get quality(): SegmentationQuality {
    return this.fallback?.quality ?? this.currentQuality;
  }

  /** The camera track this processor reads (LiveKit's track.mediaStreamTrack is its *output*). */
  get inputTrack(): MediaStreamTrack | undefined {
    return this.fallback?.inputTrack ?? this.sourceTrack;
  }

  /** True when setQuality() can change the model without rebuilding (no fallback, not failed). */
  get canSwapQuality() {
    return !this.fallback && !this.failedReason && !!this.compositor;
  }

  /** Set once the pipeline has broken mid-call; the caller should rebuild. */
  get failed() {
    return !!this.failedReason;
  }

  /** Which pipeline is actually running — for diagnostics. */
  get pipeline(): 'worker' | 'main' {
    return this.fallback ? 'main' : 'worker';
  }

  // -------------------------------------------------------------------- Setup

  async init(opts: VideoProcessorOptions) {
    this.stopped = false;
    this.sourceTrack = opts.track;
    if (disabledReason || !supportsWorkerBackground()) {
      await this.initFallback(opts);
      return;
    }
    try {
      await withTimeout(this.initWorkers(opts.track), INIT_TIMEOUT_MS, 'worker pipeline start');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[bg-worker] could not start, using the main-thread processor:', err);
      await this.teardownWorkers();
      disableWorkerBackground(reason);
      await this.initFallback(opts);
    }
  }

  private async initFallback(opts: VideoProcessorOptions) {
    this.fallback = new MediapipeBackgroundProcessor({ ...this.options, quality: this.currentQuality });
    await this.fallback.init(opts);
    this.processedTrack = this.fallback.processedTrack;
  }

  private async initWorkers(track: MediaStreamTrack) {
    const settings = track.getSettings();
    const width = settings.width ?? 640;
    const height = settings.height ?? 360;
    this.aspect = width / Math.max(1, height);

    const worker = new Worker(new URL('./backgroundCompositor.worker.ts', import.meta.url), { type: 'module' });
    this.compositor = worker;
    const started = new Promise<MediaStreamTrack | undefined>(
      (resolve, reject) => (this.compositorStarted = { resolve, reject }),
    );
    worker.onmessage = (event: MessageEvent<CompositorResponse>) => this.onCompositorMessage(event.data);
    worker.onerror = (event) => {
      const message = `compositor worker error: ${event.message}`;
      if (this.compositorStarted) this.compositorStarted.reject(new Error(message));
      else this.pipelineFailed(message);
    };

    const settingsForWorker = this.compositorSettings();
    if (pageHasTrackStreams()) {
      const processor = new MediaStreamTrackProcessor({ track: track as MediaStreamVideoTrack });
      const generator = new MediaStreamTrackGenerator({ kind: 'video' });
      this.processedTrack = generator as unknown as MediaStreamTrack;
      const request: CompositorRequest = {
        type: 'init',
        io: { kind: 'streams', readable: processor.readable, writable: generator.writable },
        width,
        height,
        settings: settingsForWorker,
      };
      worker.postMessage(request, [processor.readable, generator.writable]);
      await started;
    } else {
      // A clone: transferring moves the track out of this page, and the original belongs to LiveKit.
      const clone = cloneForWorker(track);
      const request: CompositorRequest = {
        type: 'init',
        io: { kind: 'track', track: clone },
        width,
        height,
        settings: settingsForWorker,
      };
      // Throws DataCloneError where tracks aren't transferable — caught by init(), which falls back.
      worker.postMessage(request, [clone as unknown as Transferable]);
      const output = await started;
      if (!output) throw new Error('compositor worker returned no output track');
      this.processedTrack = output;
      this.watchSourceTrack();
    }
    this.compositorStarted = undefined;

    await this.startSegmenter(this.currentQuality);
    // Gave up meanwhile (init timed out and fell back): the fallback owns the rest.
    if (!this.compositor) return;
    if (this.options.mode === 'image' && this.options.imageUrl) {
      // A failed image must not stop the camera; blur is the fallback.
      await this.loadImage(this.options.imageUrl).catch((err) => console.error('[bg-worker]', err));
    }
    this.startStarvationMonitor();
    this.unregisterDiagProbe?.();
    this.unregisterDiagProbe = registerDiagProbe('background', () => this.takePerfSnapshot());
  }

  /**
   * 'track' mode only. The compositor reads an independent clone of the camera track, and a
   * clone outlives its original: LiveKit turns the camera off by stopping the original (the
   * camera light goes off, the published video stops), but the clone would keep the camera — and
   * this processor's output — running. Stopping a track fires no event, so poll it and mirror
   * its state onto the clone. restart() hands over the new track when the camera comes back.
   */
  private watchSourceTrack() {
    if (this.sourceWatch !== undefined) return;
    let last = '';
    this.sourceWatch = setInterval(() => {
      const track = this.sourceTrack;
      if (!track || !this.compositor) return;
      const ended = track.readyState === 'ended';
      const state = `${ended}/${track.enabled}`;
      if (state === last) return;
      last = state;
      this.postToCompositor({ type: 'sourceState', enabled: track.enabled, ended });
    }, SOURCE_WATCH_MS);
  }

  private compositorSettings(): CompositorSettings {
    const o = this.options;
    return {
      mode: o.mode,
      target: o.target,
      blurRadius: o.blurRadius,
      temporalSmoothing: o.temporalSmoothing,
      edgeFeather: o.edgeFeather,
      matteLo: o.matteLo,
      matteHi: o.matteHi,
      segmentationFps: o.segmentationFps,
      segmentationScheduler: o.segmentationScheduler,
      invertOverride: o.invertMask === undefined ? null : o.invertMask ? 1 : 0,
      measureGpuSync: o.measureGpuSync,
      matteSync: o.matteSync ?? false,
      photoIntervalMs: o.photoIntervalMs ?? 0,
    };
  }

  private postToCompositor(message: CompositorRequest, transfer: Transferable[] = []) {
    this.compositor?.postMessage(message, transfer);
  }

  /**
   * Builds a segmenter worker for `quality`, waits until it is loaded *and* warmed up (first
   * inference done), then hands it to the compositor and retires the previous one. The compositor
   * keeps using the previous matte source the whole time.
   */
  private async startSegmenter(quality: SegmentationQuality) {
    // The camera's shape as of init: a phone held upright gets the square model (see modelFor).
    const segmentationModel = this.options.forceModel ?? modelFor(quality, this.aspect);
    const modelPath = this.options.assetPaths?.modelAssetPath;
    const model: { url: string } | { buffer: ArrayBuffer } = modelPath
      ? { url: modelPath }
      : // A copy: the page-wide download stays cached for later swaps and the main-thread path.
        { buffer: (await loadSegmentationModel(segmentationModel)).slice().buffer };
    const worker = new Worker(new URL('./backgroundSegmenter.worker.ts', import.meta.url), { type: 'module' });
    const channel = new MessageChannel();
    let readyHandled = false;
    const ready = new Promise<SegmenterLoadTimings>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<SegmenterResponse>) => {
        const message = event.data;
        if (message.type === 'ready') {
          readyHandled = true;
          resolve(message.loadTimings);
        } else if (message.type === 'error') {
          if (!readyHandled) reject(new Error(message.message));
          else if (message.fatal && this.segmenter?.worker === worker) this.onSegmenterFailed(message.message);
        }
      };
      worker.onerror = (event) => {
        const message = `segmenter worker error: ${event.message}`;
        if (!readyHandled) reject(new Error(message));
        else if (this.segmenter?.worker === worker) this.onSegmenterFailed(message);
      };
    });
    const request: SegmenterRequest = {
      type: 'init',
      port: channel.port2,
      wasmBase: this.options.assetPaths?.wasmFileSet ?? MEDIAPIPE_WASM_BASE,
      model,
      delegate: this.options.delegate,
      quality,
      invert: MODEL_INVERT[segmentationModel],
      maskGrid: MODEL_MASK_GRID[segmentationModel],
    };
    const transfer: Transferable[] = [channel.port2];
    if ('buffer' in model) transfer.push(model.buffer);
    worker.postMessage(request, transfer);

    let timings: SegmenterLoadTimings;
    try {
      timings = await ready;
    } catch (err) {
      worker.terminate();
      throw err;
    }
    if (this.stopped || !this.compositor) {
      worker.terminate();
      return;
    }
    this.postToCompositor({ type: 'attachSegmenter', port: channel.port1 }, [channel.port1]);
    const previous = this.segmenter;
    this.segmenter = { worker, quality };
    Object.assign(this.loadTimings, timings, { modelFetchMs: 0 });
    if (previous) void this.retireSegmenter(previous);
  }

  private async retireSegmenter({ worker }: SegmenterHandle) {
    await new Promise<void>((resolve) => {
      worker.onmessage = (event: MessageEvent<SegmenterResponse>) => {
        if (event.data.type === 'stopped') resolve();
      };
      worker.onerror = () => resolve();
      setTimeout(resolve, 2000);
      worker.postMessage({ type: 'stop' } satisfies SegmenterRequest);
    });
    worker.terminate();
  }

  /** A running segmenter broke: one fresh attempt at the same model, then give up on the pipeline. */
  private onSegmenterFailed(reason: string) {
    console.error('[bg-worker] segmenter failed:', reason);
    if (this.segmenterRestarted) {
      this.pipelineFailed(`segmenter: ${reason}`);
      return;
    }
    this.segmenterRestarted = true;
    diagEvent('background-segmenter-restart', { reason });
    this.swapChain = this.swapChain
      .then(() => this.startSegmenter(this.currentQuality))
      .catch((err) => this.pipelineFailed(`segmenter restart: ${err instanceof Error ? err.message : String(err)}`));
  }

  private pipelineFailed(reason: string) {
    if (this.failedReason || this.stopped) return;
    this.failedReason = reason;
    console.error('[bg-worker] pipeline failed:', reason);
    disableWorkerBackground(reason);
    this.options.onPipelineFailure?.(reason);
  }

  private async teardownWorkers() {
    if (this.sourceWatch !== undefined) clearInterval(this.sourceWatch);
    this.sourceWatch = undefined;
    const compositor = this.compositor;
    this.compositor = undefined;
    const segmenter = this.segmenter;
    this.segmenter = undefined;
    if (compositor) {
      await new Promise<void>((resolve) => {
        this.compositorStopped = resolve;
        setTimeout(resolve, 2000);
        compositor.postMessage({ type: 'stop' } satisfies CompositorRequest);
      });
      compositor.terminate();
    }
    if (segmenter) await this.retireSegmenter(segmenter);
    this.processedTrack?.stop();
    this.processedTrack = undefined;
  }

  async restart(opts: VideoProcessorOptions) {
    this.sourceTrack = opts.track;
    if (this.fallback) {
      await this.fallback.restart(opts);
      this.processedTrack = this.fallback.processedTrack;
      return;
    }
    if (pageHasTrackStreams()) {
      const processor = new MediaStreamTrackProcessor({ track: opts.track as MediaStreamVideoTrack });
      this.postToCompositor({ type: 'replaceSource', source: { readable: processor.readable } }, [processor.readable]);
    } else {
      const clone = cloneForWorker(opts.track);
      this.postToCompositor({ type: 'replaceSource', source: { track: clone } }, [clone as unknown as Transferable]);
    }
    // The switch itself is a gap with no frames — start the starvation check over, grace included.
    this.startStarvationMonitor();
  }

  async destroy() {
    this.stopped = true;
    this.stopStarvationMonitor();
    this.unregisterDiagProbe?.();
    this.unregisterDiagProbe = undefined;
    if (this.fallback) {
      await this.fallback.destroy();
      this.processedTrack = undefined;
      return;
    }
    await this.teardownWorkers();
  }

  // ----------------------------------------------------------------- Controls

  /**
   * Changes the model without interrupting the video: the new segmenter loads and warms up in
   * its own worker while the current one keeps working, then takes over. Resolves at the
   * hand-over. Calls are queued, so overlapping toggles apply in order.
   */
  setQuality(quality: SegmentationQuality): Promise<void> {
    if (!this.canSwapQuality) return Promise.reject(new Error('this processor cannot change quality in place'));
    const run = this.swapChain.then(async () => {
      if (quality === this.currentQuality || this.stopped) return;
      await this.startSegmenter(quality);
      this.currentQuality = quality;
      // A different model is a different cost; judge it afresh.
      this.history = [];
      this.slowCallbackFired = false;
      this.fastCallbackFired = false;
    });
    this.swapChain = run.catch(() => {});
    return run;
  }

  /**
   * The camera's capture settings changed (the load governor lowering resolution/fps). In 'track'
   * mode the compositor reads its own copy of the camera, which doesn't follow the original's
   * constraints, so pass them on; in 'streams' mode it reads the original and there's nothing to do.
   */
  applySourceConstraints(constraints: MediaTrackConstraints) {
    if (this.fallback || pageHasTrackStreams()) return;
    this.postToCompositor({ type: 'sourceConstraints', constraints });
  }

  /** Re-points the callbacks — see MediapipeBackgroundProcessor.setCallbacks. */
  setCallbacks(
    callbacks: Pick<WorkerBackgroundOptions, 'onSustainedSlowFrames' | 'onSustainedFastFrames' | 'onPipelineFailure'>,
  ) {
    this.options = { ...this.options, ...callbacks };
    this.fallback?.setCallbacks(callbacks);
  }

  /**
   * Matte timing and photo mode (see backgroundCompositor.worker's header). Worker pipeline only:
   * the main-thread fallback keeps compositing every frame with the latest matte.
   */
  setFrameMode(mode: { matteSync?: boolean; photoIntervalMs?: number }) {
    if (this.fallback) return;
    this.options = { ...this.options, ...mode };
    this.postToCompositor({
      type: 'settings',
      settings: { matteSync: this.options.matteSync ?? false, photoIntervalMs: this.options.photoIntervalMs ?? 0 },
    });
  }

  /**
   * Cause-finding experiment (CompositorSettings.outputScale / segmentPaused): applied in place,
   * not remembered — a rebuilt processor starts without it. Pass `{}` to end it. Worker pipeline
   * only; returns false on the fallback.
   */
  setExperiment(experiment: { outputScale?: number; segmentPaused?: boolean }): boolean {
    if (this.fallback) return false;
    this.postToCompositor({
      type: 'settings',
      settings: { outputScale: experiment.outputScale ?? 1, segmentPaused: experiment.segmentPaused ?? false },
    });
    return true;
  }

  /** True when setFrameMode does anything (the worker pipeline is running, not the fallback). */
  get supportsFrameMode() {
    return !this.fallback;
  }

  /** Live-updates the numeric knobs, like MediapipeBackgroundProcessor.updateOptions. */
  updateOptions(options: Parameters<MediapipeBackgroundProcessor['updateOptions']>[0]) {
    if (this.fallback) {
      this.fallback.updateOptions(options);
      return;
    }
    this.options = { ...this.options, ...options };
    this.postToCompositor({ type: 'settings', settings: this.compositorSettings() });
  }

  /**
   * Switches between blurred and still-image backgrounds. Rejects if the image cannot be loaded;
   * the effect keeps running on blur in that case (same contract as the main-thread processor).
   */
  async setBackground(options: { mode: BackgroundMode; imageUrl?: string | null }) {
    if (this.fallback) {
      await this.fallback.setBackground(options);
      return;
    }
    this.options = { ...this.options, ...options };
    this.postToCompositor({ type: 'settings', settings: { mode: this.options.mode } });
    if (options.mode !== 'image') return;
    await this.loadImage(this.options.imageUrl ?? null);
  }

  private async loadImage(url: string | null) {
    // Every load takes a ticket; a slower earlier load must not overwrite a newer one.
    const token = ++this.imageLoadToken;
    if (!url) {
      this.loadedImageUrl = undefined;
      this.postToCompositor({ type: 'setImage', image: null });
      return;
    }
    if (url === this.loadedImageUrl) return;

    const image = new Image();
    // Required: a tainted image can't be turned into an ImageBitmap for the worker.
    image.crossOrigin = 'anonymous';
    image.src = url;
    let bitmap: ImageBitmap;
    try {
      await image.decode();
      bitmap = await createImageBitmap(image);
    } catch {
      throw new Error('背景画像を読み込めませんでした。URL の有効期限か、配信元の CORS 設定を確認してください。');
    }
    if (token !== this.imageLoadToken || this.stopped || !this.compositor) {
      bitmap.close();
      return;
    }
    this.postToCompositor({ type: 'setImage', image: bitmap }, [bitmap]);
    this.loadedImageUrl = url;
  }

  /**
   * Resolves once the output is verified stable (a few frames on a warmed-up matte), or after the
   * timeout — same contract as MediapipeBackgroundProcessor.waitUntilReady.
   */
  waitUntilReady(timeoutMs = 4000): Promise<void> {
    if (this.fallback) return this.fallback.waitUntilReady(timeoutMs);
    if (this.readyResolved) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.resolveReady();
        resolve();
      }, timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private resolveReady() {
    if (this.readyResolved) return;
    this.readyResolved = true;
    this.readyWaiters.splice(0).forEach((resolve) => resolve());
  }

  // ------------------------------------------------------------ Measurements

  private onCompositorMessage(message: CompositorResponse) {
    switch (message.type) {
      case 'started':
        this.compositorStarted?.resolve(message.track);
        break;
      case 'ready':
        this.resolveReady();
        break;
      case 'stats':
        this.onStats(message.stats);
        break;
      case 'fatal':
        if (this.compositorStarted) this.compositorStarted.reject(new Error(message.message));
        else this.pipelineFailed(`compositor: ${message.message}`);
        break;
      case 'stopped':
        this.compositorStopped?.();
        break;
    }
  }

  private onStats(stats: CompositorStats) {
    addTotals(this.diag, stats);
    this.diag.seconds += stats.intervalMs / 1000;
    this.starvationFrames += stats.frames;
    emitLoadSignal({
      kind: 'background',
      frames: stats.frames,
      seconds: stats.intervalMs / 1000,
      costMsTotal: stats.compositeMsTotal + stats.segmenterWorkMsTotal,
      expectedFps: this.expectedFps(),
      maxGapMs: stats.maxGapMs,
      // matteSync / photo mode: how long frames were held for their own matte.
      matteDelayMs: stats.heldFrames ? stats.heldMsTotal / stats.heldFrames : undefined,
      ownMattePct: stats.heldFrames ? (stats.ownMatteFrames / stats.heldFrames) * 100 : undefined,
      forcedOut: stats.forcedOut || undefined,
      unmatched: stats.unmatched || undefined,
      staleDropped: stats.staleDropped || undefined,
      segmentations: stats.segmentations,
      segmentRoundTripMs: stats.segmentations ? stats.maskLatencyMsTotal / stats.segmentations : undefined,
      segmenterWorkMs: stats.segmentations ? stats.segmenterWorkMsTotal / stats.segmentations : undefined,
      threadMs: { compositor: stats.compositeMsTotal, segmenter: stats.segmenterWorkMsTotal },
      // `?? 0`: a worker script cached from before these existed reports without them.
      input: {
        frames: stats.framesIn ?? 0,
        maxGapMs: stats.inputMaxGapMs ?? 0,
        outputWaitMs: stats.outputWaitMs ?? 0,
        inputWaitMs: stats.inputWaitMs ?? 0,
        writeMs: stats.writeMs ?? 0,
      },
      gpu: {
        probes: stats.gpuProbes ?? 0,
        waitMsTotal: stats.gpuWaitMsTotal ?? 0,
        waitMsMax: stats.gpuWaitMsMax ?? 0,
        segProbes: stats.segGpuProbes ?? 0,
        segWaitMsTotal: stats.segGpuWaitMsTotal ?? 0,
        segWaitMsMax: stats.segGpuWaitMsMax ?? 0,
        frameCreateMsTotal: stats.frameCreateMsTotal ?? 0,
        readbackProbes: stats.readbackProbes ?? 0,
        readbackMsTotal: stats.readbackMsTotal ?? 0,
        readbackMsMax: stats.readbackMsMax ?? 0,
        timerLagMaxMs: stats.timerLagMaxMs ?? 0,
      },
    });
    if (inVisibilitySwitchGrace()) {
      // A window switch: these seconds say nothing about whether the effect keeps up.
      this.history = [];
      return;
    }
    this.history.push(stats);
    if (this.history.length > PERF_FAST_WINDOW_S) this.history.shift();
    if (this.readyResolved) this.checkFrameCost();
  }

  /**
   * Over the last `seconds` reports: both workers' time per frame, the frame rate, and the busier
   * worker thread's share of the time. Null without enough data.
   */
  private windowCost(seconds: number, minFrames: number) {
    if (this.history.length < seconds) return null;
    const window = this.history.slice(-seconds);
    const frames = window.reduce((sum, s) => sum + s.frames, 0);
    if (frames < minFrames) return null;
    const composite = window.reduce((sum, s) => sum + s.compositeMsTotal, 0);
    const segmenter = window.reduce((sum, s) => sum + s.segmenterWorkMsTotal, 0);
    const elapsedMs = Math.max(1, window.reduce((sum, s) => sum + s.intervalMs, 0));
    return {
      avgMs: (composite + segmenter) / Math.max(1, frames),
      fps: (frames * 1000) / elapsedMs,
      busy: Math.max(composite, segmenter) / elapsedMs,
    };
  }

  private checkFrameCost() {
    const slowCb = this.options.onSustainedSlowFrames;
    // Photo mode sends a frame a second on purpose; nothing to judge.
    if (slowCb && !this.slowCallbackFired && !(this.options.photoIntervalMs ?? 0)) {
      const expected = this.expectedFps();
      const sustained = this.windowCost(PERF_SLOW_WINDOW_S, 10);
      const spike = this.windowCost(PERF_SPIKE_WINDOW_S, 4);
      const trigger =
        sustained &&
        (sustained.busy > PERF_SLOW_BUSY ||
          (sustained.fps < expected * PERF_SLOW_FPS_RATIO && sustained.busy > PERF_BUSY_FOR_FPS))
          ? ({ trigger: 'sustained', ...sustained } as const)
          : spike && spike.busy > PERF_SPIKE_BUSY && spike.fps < expected * PERF_SPIKE_FPS_RATIO
            ? ({ trigger: 'spike', ...spike } as const)
            : null;
      if (trigger) {
        this.slowCallbackFired = true;
        slowCb({
          trigger: trigger.trigger,
          avgFrameMs: Math.round(trigger.avgMs * 10) / 10,
          fps: Math.round(trigger.fps * 10) / 10,
          expectedFps: Math.round(expected),
          busyPct: Math.round(trigger.busy * 100),
        });
      }
    }
    const fastCb = this.options.onSustainedFastFrames;
    if (fastCb && !this.fastCallbackFired) {
      const fast = this.windowCost(PERF_FAST_WINDOW_S, 60);
      if (fast && fast.avgMs < PERF_FAST_AVG_MS && fast.fps >= this.expectedFps() * PERF_FAST_MIN_FPS_RATIO) {
        this.fastCallbackFired = true;
        fastCb(fast.avgMs);
      }
    }
  }

  /**
   * The frame rate "keeping up" means: the camera's own, or with matteSync the segmentation rate
   * when that's lower (only frames with their own matte go out — the governor's camera levels and
   * phones segment slower than the camera). In photo mode, the photo rate.
   */
  private expectedFps(): number {
    const photo = this.options.photoIntervalMs ?? 0;
    if (photo > 0) return 1000 / photo;
    const rate = this.sourceTrack?.getSettings().frameRate;
    const camera = Math.min(rate && rate > 0 ? rate : 20, 30);
    return this.options.matteSync ? Math.min(camera, this.options.segmentationFps) : camera;
  }

  private startStarvationMonitor() {
    this.stopStarvationMonitor();
    if (!this.options.onSustainedSlowFrames) return;
    const now = performance.now();
    this.starvationMonitorStart = now;
    this.starvationWindowStart = now;
    this.starvationFrames = 0;
    this.starvationTimer = setInterval(() => this.checkStarvation(), 1000);
  }

  private stopStarvationMonitor() {
    if (this.starvationTimer !== undefined) clearInterval(this.starvationTimer);
    this.starvationTimer = undefined;
  }

  /** Same rule as MediapipeBackgroundProcessor.checkStarvation: under half the camera's rate for 5s. */
  private checkStarvation() {
    const now = performance.now();
    const track = this.sourceTrack;
    const inGrace = !this.readyResolved && now - this.starvationMonitorStart < STARVATION_GRACE_MS;
    const eligible =
      !this.stopped &&
      !this.slowCallbackFired &&
      !inGrace &&
      !inVisibilitySwitchGrace() &&
      document.visibilityState === 'visible' &&
      track?.readyState === 'live' &&
      track.enabled &&
      !track.muted;
    if (!eligible) {
      this.starvationWindowStart = now;
      this.starvationFrames = 0;
      return;
    }
    const elapsed = now - this.starvationWindowStart;
    if (elapsed < STARVATION_WINDOW_MS) return;
    const fps = this.starvationFrames / (elapsed / 1000);
    const expectedFps = this.expectedFps();
    this.starvationWindowStart = now;
    this.starvationFrames = 0;
    if (fps < expectedFps * STARVATION_MIN_FPS_RATIO) {
      this.slowCallbackFired = true;
      this.options.onSustainedSlowFrames?.({
        trigger: 'starved',
        fps: Math.round(fps * 10) / 10,
        expectedFps: Math.round(expectedFps),
      });
    }
  }

  /**
   * Costs since the previous call, then resets — what the diagnostics probe records (also read by
   * the blur lab). frameMsAvg is both workers' time per frame, comparable with the main-thread
   * processor's; the compositor reports once a second, so `seconds` is the span actually covered.
   */
  takePerfSnapshot(): Record<string, unknown> {
    if (this.fallback) return { ...this.fallback.takePerfSnapshot(), fallback: disabledReason };
    const d = this.diag;
    const avg = (total: number, count: number) => (count ? Math.round((total / count) * 100) / 100 : undefined);
    const data = {
      path: 'worker',
      quality: this.currentQuality,
      mode: this.options.mode,
      delegate: this.options.delegate,
      seconds: Math.round(d.seconds * 100) / 100,
      fps: d.seconds ? Math.round((d.frames / d.seconds) * 10) / 10 : undefined,
      frameMsAvg: avg(d.compositeMsTotal + d.segmenterWorkMsTotal, d.frames),
      frameMsMax: Math.round(d.compositeMsMax),
      compositeMsAvg: avg(d.compositeMsTotal, d.frames),
      segmentations: d.segmentations,
      segmentMsAvg: avg(d.segmentMsTotal, d.segmentations),
      segmentMsMax: Math.round(d.segmentMsMax),
      segmenterWorkMsAvg: avg(d.segmenterWorkMsTotal, d.segmentations),
      maskLatencyMsAvg: avg(d.maskLatencyMsTotal, d.segmentations),
      droppedFrames: d.droppedFrames || undefined,
      heldFrames: d.heldFrames || undefined,
      heldMsAvg: avg(d.heldMsTotal, d.heldFrames),
      ownMatteFrames: d.ownMatteFrames || undefined,
      forcedOut: d.forcedOut || undefined,
      staleDropped: d.staleDropped || undefined,
      unmatched: d.unmatched || undefined,
      photoSkipped: d.photoSkipped || undefined,
    };
    this.diag = { ...emptyTotals(), seconds: 0 };
    return data;
  }
}

function emptyTotals(): Omit<CompositorStats, 'intervalMs'> {
  return {
    frames: 0,
    compositeMsTotal: 0,
    compositeMsMax: 0,
    segmentations: 0,
    segmentMsTotal: 0,
    segmentMsMax: 0,
    segmenterWorkMsTotal: 0,
    maskLatencyMsTotal: 0,
    droppedFrames: 0,
    maxGapMs: 0,
    heldFrames: 0,
    heldMsTotal: 0,
    ownMatteFrames: 0,
    forcedOut: 0,
    staleDropped: 0,
    unmatched: 0,
    photoSkipped: 0,
    framesIn: 0,
    inputMaxGapMs: 0,
    outputWaitMs: 0,
    inputWaitMs: 0,
    writeMs: 0,
    gpuProbes: 0,
    gpuWaitMsTotal: 0,
    gpuWaitMsMax: 0,
    segGpuProbes: 0,
    segGpuWaitMsTotal: 0,
    segGpuWaitMsMax: 0,
    frameCreateMsTotal: 0,
    readbackProbes: 0,
    readbackMsTotal: 0,
    readbackMsMax: 0,
    timerLagMaxMs: 0,
  };
}

function addTotals(into: Omit<CompositorStats, 'intervalMs'>, stats: CompositorStats) {
  into.frames += stats.frames;
  into.compositeMsTotal += stats.compositeMsTotal;
  into.compositeMsMax = Math.max(into.compositeMsMax, stats.compositeMsMax);
  into.segmentations += stats.segmentations;
  into.segmentMsTotal += stats.segmentMsTotal;
  into.segmentMsMax = Math.max(into.segmentMsMax, stats.segmentMsMax);
  into.segmenterWorkMsTotal += stats.segmenterWorkMsTotal;
  into.maskLatencyMsTotal += stats.maskLatencyMsTotal;
  into.droppedFrames += stats.droppedFrames;
  into.maxGapMs = Math.max(into.maxGapMs, stats.maxGapMs);
  into.heldFrames += stats.heldFrames;
  into.heldMsTotal += stats.heldMsTotal;
  into.ownMatteFrames += stats.ownMatteFrames;
  into.forcedOut += stats.forcedOut;
  into.staleDropped += stats.staleDropped;
  into.unmatched += stats.unmatched;
  into.photoSkipped += stats.photoSkipped;
  into.framesIn += stats.framesIn ?? 0;
  into.inputMaxGapMs = Math.max(into.inputMaxGapMs, stats.inputMaxGapMs ?? 0);
  into.outputWaitMs += stats.outputWaitMs ?? 0;
  into.inputWaitMs += stats.inputWaitMs ?? 0;
  into.writeMs += stats.writeMs ?? 0;
  into.gpuProbes += stats.gpuProbes ?? 0;
  into.gpuWaitMsTotal += stats.gpuWaitMsTotal ?? 0;
  into.gpuWaitMsMax = Math.max(into.gpuWaitMsMax, stats.gpuWaitMsMax ?? 0);
  into.segGpuProbes += stats.segGpuProbes ?? 0;
  into.segGpuWaitMsTotal += stats.segGpuWaitMsTotal ?? 0;
  into.segGpuWaitMsMax = Math.max(into.segGpuWaitMsMax, stats.segGpuWaitMsMax ?? 0);
  into.frameCreateMsTotal += stats.frameCreateMsTotal ?? 0;
  into.readbackProbes += stats.readbackProbes ?? 0;
  into.readbackMsTotal += stats.readbackMsTotal ?? 0;
  into.readbackMsMax = Math.max(into.readbackMsMax, stats.readbackMsMax ?? 0);
  into.timerLagMaxMs = Math.max(into.timerLagMaxMs, stats.timerLagMaxMs ?? 0);
}
