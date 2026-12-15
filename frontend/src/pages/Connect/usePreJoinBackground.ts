import { startBackgroundQuality } from './loadGovernor/startLevel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LocalVideoTrack } from 'livekit-client';
import {
  prefetchSegmentationAssets,
  supportsMediapipeBackground,
  type SegmentationQuality,
} from '../../lib/video/MediapipeBackgroundProcessor';
import {
  canSwapQualityInPlace,
  createBackgroundProcessor,
  isBackgroundProcessor,
  isFailedProcessor,
  removeBackgroundProcessor,
  type BackgroundProcessor,
} from '../../lib/video/backgroundProcessor';
import { BlankFrameProcessor } from '../../lib/video/BlankFrameProcessor';
import { useT } from '../../lib/locale';
import {
  useBackgroundLibrary,
  readStoredChoice,
  writeStoredChoice,
  detectSegmentationQuality,
  detectSegmentationFps,
  isMobileDevice,
  qualityWithinLoadDeadline,
  HIGH_MODEL_FALLBACK_MESSAGE,
  HIGH_MODEL_FALLBACK_MESSAGE_EN,
  type BackgroundMode,
} from './backgroundLibrary';
import type { BackgroundEffectState } from './useBackgroundEffect';

function hookLog(msg: string, data?: Record<string, unknown>) {
  const t = typeof performance !== 'undefined' ? performance.now().toFixed(0) : '?';
  console.log(`[usePreJoinBackground t=${t}ms] ${msg}`, data ?? '');
}

/**
 * The background picker for the pre-join screen.
 *
 * Applies the effect directly to the caller's own `LocalVideoTrack` (the same track
 * that will later be published for the call — see `PreJoinScreen`), via
 * `track.setProcessor()`. This mirrors `useBackgroundEffect`'s `applyEffect` almost
 * exactly; the two will merge once the in-call track is also just "the pre-join
 * track, kept alive" rather than a separately-created one.
 *
 * Choices are written to localStorage as they are made, which is what the call
 * reads on join — so this screen configures the call, it does not just preview it.
 */
export function usePreJoinBackground(track: LocalVideoTrack | null, isGuest = false) {
  const t = useT();
  const supported = useMemo(() => supportsMediapipeBackground(), []);
  const stored = useMemo(() => readStoredChoice(isGuest), [isGuest]);

  // Start downloading the segmentation models and runtime as soon as this screen opens — before
  // the camera permission prompt is answered, not after the track exists — so they're usually
  // there by the time the effect is first applied. Matters most for invite-link guests, who skip
  // the /connect lobby page (the only other place that prefetches) and default to blur. Same
  // skips as that page: phones (light model, effect off) and anyone with the effect off.
  // prefetchSegmentationAssets is idempotent, and a later load shares the in-flight download.
  useEffect(() => {
    if (!supported || isMobileDevice() || stored.mode === 'off') return;
    prefetchSegmentationAssets();
  }, [supported, stored.mode]);

  const [mode, setMode] = useState<BackgroundMode>(stored.mode);
  const [imageId, setImageId] = useState<string | undefined>(stored.imageId);
  // Starts at whatever the track already has attached, so a remount doesn't
  // rebuild a processor at a different quality than what's already running.
  // Otherwise: the stored manual override, or a fresh capability-based guess —
  // see detectSegmentationQuality().
  const [quality, setQualityState] = useState<SegmentationQuality>(() => {
    const existing = track?.getProcessor();
    if (isBackgroundProcessor(existing)) return existing.quality;
    // The call's remembered start (loadGovernor/startLevel): a machine that ended up on 'balanced'
    // doesn't load 'high' for the preview either.
    return startBackgroundQuality(stored.quality ?? detectSegmentationQuality());
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // When a background effect is stored, keep isReady false until the processor
  // is attached so the raw room is never visible.
  const [isReady, setIsReady] = useState(() => {
    const initial = stored.mode === 'off';
    hookLog('isReady initial state', { initial, storedMode: stored.mode });
    return initial;
  });

  const processorRef = useRef<BackgroundProcessor | null>(null);
  // See useBackgroundEffect.ts for why these exist — this hook mirrors its automatic
  // high <-> balanced adjustment in both directions.
  const autoDowngradedRef = useRef(false);
  const autoUpgradedRef = useRef(false);
  const setQualityRef = useRef<((q: SegmentationQuality) => Promise<boolean>) | undefined>(undefined);
  // Re-applies the current choice from scratch; see handlePipelineFailure.
  const reapplyRef = useRef<(() => Promise<unknown>) | undefined>(undefined);

  const { uploads, imageUrlFor, uploadBackground, deleteBackground } =
    useBackgroundLibrary(supported);

  /** See useBackgroundEffect.ts's handlePerfDowngrade — same idea, pre-join track. */
  const handlePerfDowngrade = useCallback(() => {
    if (autoDowngradedRef.current) return;
    autoDowngradedRef.current = true;
    console.warn('[PreJoin] background effect running slow, falling back to balanced quality');
    void setQualityRef.current?.('balanced').then((ok) => {
      if (ok) setError(t('処理が重かったため、背景エフェクトを標準画質に切り替えました。', 'Background effect switched to standard quality because processing was too heavy.'));
    });
  }, [t]);

  /** See useBackgroundEffect.ts's handlePerfUpgrade — same idea, pre-join track. */
  const handlePerfUpgrade = useCallback(() => {
    if (autoUpgradedRef.current || isMobileDevice()) return;
    autoUpgradedRef.current = true;
    console.info('[PreJoin] background effect has headroom, trying high quality');
    void setQualityRef.current?.('high').then((ok) => {
      if (ok) setError(t('処理に余裕があるため、背景エフェクトを高精細画質に切り替えました。', 'Background effect switched to high quality because there is headroom.'));
    });
  }, [t]);

  /** See useBackgroundEffect.ts's handlePipelineFailure — same idea, pre-join track. */
  const handlePipelineFailure = useCallback(() => {
    void reapplyRef.current?.().catch((e) => console.error('[PreJoin] failed to rebuild background effect:', e));
  }, []);

  /**
   * 'high' was asked for but its model didn't arrive in time (see qualityWithinLoadDeadline):
   * settle on 'balanced' as if the person had picked it, including for future joins on this
   * device. Also latches autoUpgradedRef so the balanced processor's own headroom check doesn't
   * go straight back to retrying the same download every few seconds. Deliberately not routed
   * through setQuality('balanced'), which would reset that latch; a manual toggle to 'high'
   * doesn't consult it at all, so the person can still retry by hand.
   */
  const handleHighModelFallback = useCallback((fallbackMode: BackgroundMode, fallbackImageId: string | undefined) => {
    autoUpgradedRef.current = true;
    writeStoredChoice({ mode: fallbackMode, imageId: fallbackImageId, quality: 'balanced' });
    setQualityState('balanced');
    setError(t(HIGH_MODEL_FALLBACK_MESSAGE, HIGH_MODEL_FALLBACK_MESSAGE_EN));
  }, [t]);

  /**
   * Brings the track in line with the requested effect. Reuses the running
   * processor where it can — rebuilding one means reloading the segmentation
   * model, which is a visible stall (and a 16 MB download on the 'high' model).
   *
   * Resolves to the quality actually applied, which is 'balanced' instead of a
   * requested 'high' whenever that model couldn't be loaded in time — callers that
   * persist the choice afterwards must store this, not what they asked for.
   */
  const applyEffect = useCallback(
    async (
      nextMode: BackgroundMode,
      nextImageId: string | undefined,
      nextQuality: SegmentationQuality,
    ): Promise<SegmentationQuality> => {
      hookLog('applyEffect() called', { nextMode, nextImageId, nextQuality, hasTrack: !!track });
      if (!track) return nextQuality;

      if (nextMode === 'off') {
        await removeBackgroundProcessor(track);
        processorRef.current = null;
        hookLog('applyEffect() mode=off, isReady=true immediately');
        setIsReady(true);
        return nextQuality;
      }

      const imageUrl = nextMode === 'image' ? imageUrlFor(nextImageId) : undefined;
      if (nextMode === 'image' && !imageUrl) {
        throw new Error(t('選択した背景画像が見つかりませんでした。', 'The selected background image could not be found.'));
      }

      // Get the 'high' model into memory (or give up on it) *before* touching whatever is
      // currently running — a processor that's already 'high' has nothing to load.
      let effectiveQuality = nextQuality;
      const attachedBefore = track.getProcessor();
      if (
        nextQuality === 'high' &&
        !(isBackgroundProcessor(attachedBefore) && attachedBefore.quality === 'high')
      ) {
        effectiveQuality = await qualityWithinLoadDeadline('high');
        hookLog('applyEffect() high model deadline result', { effectiveQuality });
        if (effectiveQuality !== nextQuality) handleHighModelFallback(nextMode, nextImageId);
      }

      // Ask the track itself rather than trusting processorRef alone, and adopt
      // a match — otherwise a second caller (or a StrictMode-doubled effect) that
      // doesn't recognize the ref rebuilds a working processor from scratch,
      // tearing down its WebGL context / segmentation pipeline mid-flight.
      const existingOnTrack = track.getProcessor();
      const current = isBackgroundProcessor(existingOnTrack) ? existingOnTrack : processorRef.current;
      const reusable = !!current && track.getProcessor() === current && !isFailedProcessor(current);
      const qualityMatches = current?.quality === effectiveQuality;
      hookLog('applyEffect() decision', { reusable, qualityMatches, currentQuality: current?.quality });

      if (reusable && (qualityMatches || canSwapQualityInPlace(current))) {
        processorRef.current = current;
        // The worker processor changes model in place, with the preview running throughout.
        if (!qualityMatches && canSwapQualityInPlace(current)) await current.setQuality(effectiveQuality);
        await current.setBackground({
          mode: nextMode === 'image' ? 'image' : 'blur',
          imageUrl: imageUrl ?? null,
        });
        // setBackground() only swaps which image/blur is composited; it does not
        // mean the *next* composited frame is out yet, let alone verified (matte
        // polarity, temporal smoothing) — wait for the processor to confirm its
        // own output before telling the caller it's safe to show.
        await current.waitUntilReady();
        hookLog('applyEffect() reuse path done, isReady=true');
        setIsReady(true);
        return effectiveQuality;
      }

      // Otherwise — a main-thread processor at a different quality, a broken worker
      // pipeline, or nothing attached yet — build a new processor, which means a new
      // segmenter load. Only one segmenter may be alive at a time (see
      // MediapipeBackgroundProcessor.init()'s doc comment), so the old one has
      // to be torn down first — block the preview for that gap instead of
      // flashing the viewer's real, un-blurred background.
      // Don't rely on isReady already being false here — assert it. A brand
      // new processor is about to be built and is not yet proven stable.
      hookLog('applyEffect() building a new processor, isReady=false', {
        hadExistingProcessor: !!track.getProcessor(),
      });
      setIsReady(false);
      if (track.getProcessor()) await track.stopProcessor();

      // With nothing attached, the track would fall straight back to raw camera video
      // for as long as the new model takes to load — bridge through a blank
      // placeholder instead. Nobody but this browser sees the pre-join track, but
      // isReady already hides it from *this* screen's own preview too, so this just
      // keeps that hidden gap from ever carrying raw video either. See
      // BlankFrameProcessor's doc comment.
      await track.setProcessor(new BlankFrameProcessor());

      const processor = createBackgroundProcessor({
        quality: effectiveQuality,
        mode: nextMode === 'image' ? 'image' : 'blur',
        imageUrl: imageUrl ?? null,
        blurRadius: 16,
        temporalSmoothing: 0.25,
        edgeFeather: 1.5,
        matteLo: 0.3,
        matteHi: 0.75,
        segmentationFps: detectSegmentationFps(),
        segmentationScheduler: 'exact',
        // Each frame with its own matte, as in the call at governor level 0 (this processor is
        // carried into the call as is).
        matteSync: true,
        // Only 'high' has anywhere lighter to fall back to, and only 'balanced' has
        // anywhere heavier to try. Checked at call time: the worker processor changes
        // quality in place, so the same processor can be either over its life.
        onSustainedSlowFrames: () => {
          if (processor.quality === 'high') handlePerfDowngrade();
        },
        onSustainedFastFrames: () => {
          if (processor.quality === 'balanced') handlePerfUpgrade();
        },
        onPipelineFailure: handlePipelineFailure,
      });
      hookLog('applyEffect() calling track.setProcessor()');
      const tSetProcessor = performance.now();
      await track.setProcessor(processor);
      hookLog('applyEffect() track.setProcessor() resolved', {
        ms: Math.round(performance.now() - tSetProcessor),
      });
      processorRef.current = processor;
      // setProcessor() resolves once the model is loaded and the pipeline is
      // wired, not once its output has been verified — see waitUntilReady().
      const tWait = performance.now();
      await processor.waitUntilReady();
      hookLog('applyEffect() waitUntilReady() resolved, isReady=true NOW', {
        ms: Math.round(performance.now() - tWait),
      });
      setIsReady(true);
      return effectiveQuality;
    },
    [track, imageUrlFor, handlePerfDowngrade, handlePerfUpgrade, handleHighModelFallback, handlePipelineFailure, t],
  );

  const commit = useCallback(
    async (next: { mode?: BackgroundMode; imageId?: string }) => {
      const nextMode = next.mode ?? mode;
      const nextImageId = 'imageId' in next ? next.imageId : imageId;

      setBusy(true);
      setError('');
      try {
        // Save first: the preview is a nicety, the stored choice is the point, and
        // it should stick even where the preview cannot run.
        writeStoredChoice({ mode: nextMode, imageId: nextImageId, quality });
        setMode(nextMode);
        setImageId(nextImageId);
        await applyEffect(nextMode, nextImageId, quality);
      } catch (e) {
        console.error('[PreJoin] failed to apply background effect:', e);
        setError(e instanceof Error ? e.message : t('エフェクトの適用に失敗しました', 'Could not apply the effect'));
      } finally {
        setBusy(false);
      }
    },
    [applyEffect, imageId, mode, quality, t],
  );

  /**
   * The manual Balanced/High toggle — see BackgroundControls. Also the path
   * handlePerfDowngrade uses to fall back automatically; returns whether it
   * succeeded so the caller can decide whether to surface a message.
   */
  const setQuality = useCallback(
    async (nextQuality: SegmentationQuality) => {
      if (nextQuality === 'high') autoDowngradedRef.current = false;
      if (nextQuality === 'balanced') autoUpgradedRef.current = false;
      setBusy(true);
      setError('');
      try {
        writeStoredChoice({ mode, imageId, quality: nextQuality });
        setQualityState(nextQuality);
        const applied = await applyEffect(mode, imageId, nextQuality);
        // A 'high' that fell back to 'balanced' isn't a success for the caller's purposes
        // (handlePerfUpgrade would otherwise announce an upgrade that didn't happen) —
        // handleHighModelFallback has already said what actually happened.
        return applied === nextQuality;
      } catch (e) {
        console.error('[PreJoin] failed to change segmentation quality:', e);
        setError(e instanceof Error ? e.message : t('画質の変更に失敗しました', 'Could not change the quality'));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applyEffect, mode, imageId, t],
  );

  useEffect(() => {
    setQualityRef.current = setQuality;
  }, [setQuality]);

  useEffect(() => {
    reapplyRef.current = () => applyEffect(mode, imageId, quality);
  }, [applyEffect, mode, imageId, quality]);

  // The track may not exist yet on first render (still being created), or may be
  // replaced (device switch) — (re-)apply the stored effect whenever it shows up.
  //
  // Guard is `restoredRef.current` alone, checked and set synchronously — NOT
  // `track.getProcessor()`, which stays null until the asynchronous `applyEffect`
  // below actually finishes. In React's StrictMode dev double-invoke (mount ->
  // cleanup -> mount again), the second invocation runs before the first
  // `applyEffect` call has resolved; gating on `getProcessor()` let both
  // invocations through, each building its own MediapipeBackgroundProcessor and
  // racing to `setProcessor()` — the first one's WebGL context and pipeline gets
  // torn down mid-flight, which is why the effect only sometimes actually worked.
  const restoredRef = useRef(false);
  useEffect(() => {
    hookLog('restore effect fired', {
      supported,
      hasTrack: !!track,
      mode,
      imageId,
      alreadyRestored: restoredRef.current,
    });
    if (!supported || mode === 'off') {
      // Genuinely nothing to wait for: no background effect will ever be
      // applied, so there is no reason to keep the preview blocked.
      hookLog('restore effect: nothing to apply, isReady=true', { supported, mode });
      setIsReady(true);
      return;
    }
    if (!track) {
      // Camera/mic permission hasn't resolved yet — leave isReady at whatever
      // it already is (false, from the initial state) and wait for track to
      // show up. Treating "no track yet" the same as "mode is off" here used
      // to set isReady=true before the camera even existed; by the time the
      // track appeared a few hundred ms later, isReady was already stuck true
      // from this branch, so PreJoinScreen's `ready` gate — which only checks
      // `!videoTrack || isBackgroundReady` — passed immediately and revealed
      // the raw, un-blurred camera the instant permission was granted, with
      // the real effect only catching up ~1-2s later. See the console trace
      // from 2026-09-09 for the exact repro.
      hookLog('restore effect: no track yet, waiting (isReady untouched)');
      return;
    }
    if (mode === 'image' && imageId && !imageUrlFor(imageId)) {
      hookLog('restore effect: image not loaded yet, waiting for library');
      return;
    }
    if (restoredRef.current) return;
    restoredRef.current = true;

    hookLog('restore effect: calling applyEffect (initial, one-shot)', { quality });
    void applyEffect(mode, imageId, quality).catch((e) => {
      console.error('[PreJoin] failed to restore background effect:', e);
      hookLog('restore effect: applyEffect FAILED, isReady=true', { err: String(e) });
      setIsReady(true);
    });
  }, [supported, track, applyEffect, imageUrlFor, mode, imageId, quality]);

  const handleUpload = useCallback(
    async (file: File) => {
      setBusy(true);
      setError('');
      try {
        const uploaded = await uploadBackground(file);
        // Select it immediately — uploading a background and not using it is not a thing.
        const applied = await applyEffect('image', uploaded.id, quality);
        setMode('image');
        setImageId(uploaded.id);
        writeStoredChoice({ mode: 'image', imageId: uploaded.id, quality: applied });
      } catch (e) {
        console.error('[PreJoin] background upload failed:', e);
        setError(e instanceof Error ? e.message : t('アップロードに失敗しました', 'Upload failed'));
      } finally {
        setBusy(false);
      }
    },
    [applyEffect, uploadBackground, quality, t],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      setBusy(true);
      setError('');
      try {
        await deleteBackground(id);
        // Deleting the background currently on screen leaves nothing to show.
        if (imageId === id) {
          const applied = await applyEffect('blur', undefined, quality);
          setMode('blur');
          setImageId(undefined);
          writeStoredChoice({ mode: 'blur', quality: applied });
        }
      } catch (e) {
        console.error('[PreJoin] background delete failed:', e);
        setError(e instanceof Error ? e.message : t('削除に失敗しました', 'Delete failed'));
      } finally {
        setBusy(false);
      }
    },
    [applyEffect, deleteBackground, imageId, quality, t],
  );

  const state: BackgroundEffectState = {
    supported,
    mode,
    imageId,
    quality,
    uploads,
    busy,
    error,
    commit,
    setQuality,
    // The load governor only runs in the call; nothing lowers the segmentation rate here.
    setPerformanceProfile: () => {},
    setPhotoInterval: () => false,
    setOutputExperiment: () => false,
    canAutoUpgradeQuality: () => false,
    rememberAutoHigh: () => {},
    handleUpload,
    handleDelete,
    imageUrlFor,
  };

  return { state, isReady };
}
