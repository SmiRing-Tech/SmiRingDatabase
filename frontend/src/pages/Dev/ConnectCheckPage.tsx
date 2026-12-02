import { useCallback, useRef, useState } from 'react';
import { Track } from 'livekit-client';
import { WorkerBackgroundProcessor, supportsWorkerBackground } from '../../lib/video/WorkerBackgroundProcessor';
import { subscribeLoadSignals, type LoadSignal } from '../../lib/loadSignals';
import { recordTelemetry, startTelemetry, stopTelemetry } from '../../lib/connectTelemetry';
import { VIDEO_CAPTURE_CONSTRAINTS } from '../../components/Connect/captureConstraints';
import { detectSegmentationFps, readStoredChoice } from '../Connect/backgroundLibrary';

/**
 * /dev/connect-check — "why doesn't my camera reach the others smoothly?" in about two minutes,
 * without waiting for calls (2026-12-01).
 *
 * The symptom it is for (calls 2026-11-24 .. 30, Windows Iris Xe / AMD, two 8GB M1 Macs): with
 * the background effect on, each composited frame took 47-80ms to hand to the sender instead of
 * ~25, so 9-15 of 20 camera frames a second went out; the same machine without the effect sent
 * them all. This page runs the call's real pipeline — the same camera settings, the same
 * WorkerBackgroundProcessor with matteSync, and a VP8 sender at 720p/360p/180p like the call's
 * simulcast (three plain senders over a loopback connection: no server needed) — and changes one
 * thing per phase:
 *   camera   camera straight to the sender, no effect (the floor)
 *   effect   the effect as in the call
 *   half     the effect composited at half size (the read-back / GPU work drops ~4x)
 *   noseg    the effect with segmentation paused (the segmenter's GPU work gone)
 *   nosend   the effect with nothing encoding it (the sender's share of the hand-over gone)
 * and judges the cause with the decision table in verdict() below. Results go
 * to the load telemetry as room "connect-check" when signed in, and can always be copied.
 *
 * Public like /dev/blur-lab: it uses only this machine's camera, so a slow machine's owner can
 * just open the link.
 */

const PHASE_MS = 15_000;
const SETTLE_MS = 4_000;

type PhaseName = 'camera' | 'effect' | 'half' | 'noseg' | 'nosend';
const PHASES: { name: PhaseName; label: string }[] = [
  { name: 'camera', label: 'エフェクトなし（カメラをそのまま送信）' },
  { name: 'effect', label: '背景エフェクトあり（通話と同じ）' },
  { name: 'half', label: '背景エフェクト・半分の大きさで合成' },
  { name: 'noseg', label: '背景エフェクト・切り抜きを止める' },
  { name: 'nosend', label: '背景エフェクト・送信なし' },
];

interface PhaseResult {
  name: PhaseName;
  /** Camera frames per second fed to the sender (media-source), and sent on the 720p layer. */
  fedFps?: number;
  sentFps?: number;
  /** Encode ms per frame on the 720p layer, and all layers' encode ms per second. */
  encodeMs?: number;
  encodeMsPerSec?: number;
  /** Effect pipeline (worker): frames read / out per second, reading waited for the camera and
   *  writing to the output took (ms/s), write per frame (ms). */
  inFps?: number;
  outFps?: number;
  inputWait?: number;
  write?: number;
  writePerFrame?: number;
  gpuComposite?: number;
  gpuSegment?: number;
  readback?: number;
  frameCreate?: number;
  workerLag?: number;
  /** Independent probes: GPU fixed draw, CPU fixed work (ms). */
  gpuProbe?: number;
  cpuProbe?: number;
}

const round = (v: number | undefined, digits = 1) =>
  v === undefined || !Number.isFinite(v) ? undefined : Math.round(v * 10 ** digits) / 10 ** digits;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Three VP8 senders (720p / 360p / 180p) to a second local connection: the call's simulcast, without an SFU. */
async function openLoopback(track: MediaStreamTrack) {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  pc1.onicecandidate = (e) => e.candidate && void pc2.addIceCandidate(e.candidate);
  pc2.onicecandidate = (e) => e.candidate && void pc1.addIceCandidate(e.candidate);
  const layers = [
    { scale: 1, kbps: 1700 },
    { scale: 2, kbps: 450 },
    { scale: 4, kbps: 160 },
  ];
  const caps = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const vp8 = caps.filter((c) => c.mimeType.toLowerCase() === 'video/vp8');
  const senders = layers.map((layer) => {
    const tx = pc1.addTransceiver(track, {
      direction: 'sendonly',
      sendEncodings: [{ maxBitrate: layer.kbps * 1000, maxFramerate: 20, scaleResolutionDownBy: layer.scale }],
    });
    if (vp8.length) tx.setCodecPreferences(vp8);
    return tx.sender;
  });
  const offer = await pc1.createOffer();
  await pc1.setLocalDescription(offer);
  await pc2.setRemoteDescription(offer);
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(answer);
  return {
    pc: pc1,
    senders,
    setTrack: (next: MediaStreamTrack | null) => Promise.all(senders.map((s) => s.replaceTrack(next))),
    close: () => {
      pc1.close();
      pc2.close();
    },
  };
}

type SenderTotals = { at: number; frames: number[]; encode: number[]; fps720?: number; fed?: number };

async function readSenders(pc: RTCPeerConnection): Promise<SenderTotals> {
  const report = await pc.getStats();
  const frames: number[] = [];
  const encode: number[] = [];
  let fps720: number | undefined;
  let tallest = 0;
  let fed: number | undefined;
  report.forEach((stat) => {
    if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
      frames.push(stat.framesEncoded ?? 0);
      encode.push(stat.totalEncodeTime ?? 0);
      if ((stat.frameHeight ?? 0) >= tallest) {
        tallest = stat.frameHeight ?? 0;
        fps720 = stat.framesPerSecond;
      }
    }
    if (stat.type === 'media-source' && stat.kind === 'video' && typeof stat.framesPerSecond === 'number') {
      fed = Math.max(fed ?? 0, stat.framesPerSecond);
    }
  });
  return { at: performance.now(), frames, encode, fps720, fed };
}

/**
 * The decision table, applied to one run. Candidates (2026-12-01):
 *   H1 our GPU work (compositing + segmenting) too much for this GPU: big GPU waits, probe normal
 *   H2 the whole GPU contended (tiles, decoding, other apps): big GPU waits and a slow probe
 *   H3 the GPU->CPU read-back of our frames for the software encoder: small GPU waits, slow read-back
 *   H4 inside Chrome / the sender, past the GPU: all of the above fast, much better without sending
 *   H5 the effect's worker thread itself held up: its timer runs late
 * (H6, the whole machine's CPU, shows in the CPU probe.) The half-size and no-segmentation phases
 * say which change helps, whatever the cause.
 */
function verdict(results: PhaseResult[]): string[] {
  const by = Object.fromEntries(results.map((r) => [r.name, r])) as Partial<Record<PhaseName, PhaseResult>>;
  const cam = by.camera;
  const eff = by.effect;
  const lines: string[] = [];
  if (!eff || eff.writePerFrame === undefined) return ['背景エフェクトの計測ができませんでした（このブラウザでは Worker 版が動かない可能性があります）。'];
  const slow = eff.writePerFrame >= 40 || (eff.inFps !== undefined && cam?.fedFps !== undefined && eff.inFps < cam.fedFps * 0.85);
  lines.push(
    slow
      ? `症状あり: エフェクトありで送信に渡るコマ ${eff.fedFps ?? '-'}fps（エフェクトなし ${cam?.fedFps ?? '-'}fps）、1コマの受け渡し ${eff.writePerFrame}ms。`
      : `症状なし: 1コマの受け渡し ${eff.writePerFrame}ms、送信に渡るコマ ${eff.fedFps ?? '-'}fps。`,
  );
  if (!slow) return lines;
  const gain = (r?: PhaseResult) =>
    r?.writePerFrame !== undefined && eff.writePerFrame ? 1 - r.writePerFrame / eff.writePerFrame : undefined;
  const half = gain(by.half);
  const noseg = gain(by.noseg);
  const nosend = gain(by.nosend);
  const gpuHigh = (eff.gpuComposite ?? 0) + (eff.gpuSegment ?? 0) >= 15;
  const probeSlow = cam?.gpuProbe !== undefined && eff.gpuProbe !== undefined && eff.gpuProbe >= Math.max(2, cam.gpuProbe * 2);
  if (gpuHigh && probeSlow) lines.push('→ H2: GPU全体が混んでいる（関係ない小さなGPU処理も遅くなる）。');
  else if (gpuHigh) lines.push('→ H1: こちらのGPU処理（合成・切り抜き）が重い。');
  if (!gpuHigh && (eff.readback ?? 0) >= 20) lines.push('→ H3: 合成した画像をCPU側に読み戻す変換が遅い。');
  if ((eff.workerLag ?? 0) >= 50) lines.push('→ H5: 背景ワーカーのスレッドが詰まっている。');
  if (half !== undefined) lines.push(`半分の大きさで合成: 受け渡し ${Math.round(half * 100)}% 短縮`);
  if (noseg !== undefined) lines.push(`切り抜きを止める: 受け渡し ${Math.round(noseg * 100)}% 短縮`);
  if (nosend !== undefined) lines.push(`送信なし: 受け渡し ${Math.round(nosend * 100)}% 短縮${nosend >= 0.4 ? '（→ H4: 送信側・Chromeの中の詰まりが大きい）' : ''}`);
  if (lines.length === 1) lines.push('→ どの候補にもはっきり当てはまらない（結果をそのまま共有してください）。');
  return lines;
}

export default function ConnectCheckPage() {
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  const [results, setResults] = useState<PhaseResult[]>([]);
  const [conclusion, setConclusion] = useState<string[]>([]);
  const [error, setError] = useState('');
  const previewRef = useRef<HTMLVideoElement | null>(null);

  const run = useCallback(async () => {
    setRunning(true);
    setError('');
    setResults([]);
    setConclusion([]);
    const cleanups: (() => void)[] = [];
    const collected: PhaseResult[] = [];
    startTelemetry('connect-check', { kind: 'connect-check' });
    try {
      if (!supportsWorkerBackground()) throw new Error('このブラウザでは通話と同じ背景エフェクト（Worker版）が動きません。Chrome か Edge で開いてください。');
      setStatus('カメラを起動しています…');
      const stream = await navigator.mediaDevices.getUserMedia({ video: VIDEO_CAPTURE_CONSTRAINTS, audio: false });
      const camera = stream.getVideoTracks()[0];
      cleanups.push(() => camera.stop());
      const settings = camera.getSettings();
      recordTelemetry('check-camera', { width: settings.width, height: settings.height, frameRate: settings.frameRate });

      // Probes, as in the call.
      let cpu = { n: 0, sum: 0 };
      let gpu = { n: 0, sum: 0 };
      const cpuWorker = new Worker(new URL('../../lib/cpuProbe.worker.ts', import.meta.url), { type: 'module' });
      const gpuWorker = new Worker(new URL('../../lib/gpuProbe.worker.ts', import.meta.url), { type: 'module' });
      cpuWorker.onmessage = (e: MessageEvent<{ workMs: number }>) => {
        cpu.n += 1;
        cpu.sum += e.data.workMs;
      };
      gpuWorker.onmessage = (e: MessageEvent<{ gpuMs?: number }>) => {
        if (typeof e.data.gpuMs !== 'number') return;
        gpu.n += 1;
        gpu.sum += e.data.gpuMs;
      };
      cleanups.push(() => cpuWorker.terminate(), () => gpuWorker.terminate());

      // The effect's own reports.
      let bg: Extract<LoadSignal, { kind: 'background' }>[] = [];
      cleanups.push(
        subscribeLoadSignals((signal) => {
          if (signal.kind === 'background') bg.push(signal);
        }),
      );

      const loop = await openLoopback(camera);
      cleanups.push(() => loop.close());

      const stored = readStoredChoice();
      const processor = new WorkerBackgroundProcessor({
        quality: stored.quality ?? 'balanced',
        mode: 'blur',
        imageUrl: null,
        blurRadius: 16,
        temporalSmoothing: 0.25,
        edgeFeather: 1.5,
        matteLo: 0.3,
        matteHi: 0.75,
        segmentationFps: detectSegmentationFps(),
        segmentationScheduler: 'exact',
        matteSync: true,
      });
      cleanups.push(() => void processor.destroy().catch(() => {}));

      const show = async (track: MediaStreamTrack) => {
        if (!previewRef.current) return;
        previewRef.current.srcObject = new MediaStream([track]);
        await previewRef.current.play().catch(() => {});
      };

      for (const phase of PHASES) {
        setStatus(`計測中: ${phase.label}（${PHASES.indexOf(phase) + 1}/${PHASES.length}）`);
        if (phase.name === 'camera') {
          await show(camera);
          await loop.setTrack(camera);
        } else {
          if (!processor.processedTrack) {
            setStatus('背景エフェクトを読み込んでいます…');
            await processor.init({ kind: Track.Kind.Video, track: camera });
            await processor.waitUntilReady(20_000);
            if (processor.pipeline !== 'worker') throw new Error('Worker版の背景エフェクトを起動できませんでした。');
            setStatus(`計測中: ${phase.label}（${PHASES.indexOf(phase) + 1}/${PHASES.length}）`);
          }
          const out = processor.processedTrack!;
          await show(out);
          processor.setExperiment(
            phase.name === 'half' ? { outputScale: 0.5 } : phase.name === 'noseg' ? { segmentPaused: true } : {},
          );
          await loop.setTrack(phase.name === 'nosend' ? null : out);
        }
        await sleep(SETTLE_MS);
        bg = [];
        cpu = { n: 0, sum: 0 };
        gpu = { n: 0, sum: 0 };
        const before = await readSenders(loop.pc);
        await sleep(PHASE_MS - SETTLE_MS);
        const after = await readSenders(loop.pc);
        const seconds = (after.at - before.at) / 1000;

        const r: PhaseResult = { name: phase.name };
        if (phase.name !== 'nosend') {
          const encodeSec = after.encode.reduce((a, v, i) => a + v - (before.encode[i] ?? 0), 0);
          const frames0 = after.frames[0] - (before.frames[0] ?? 0);
          const encode0 = after.encode[0] - (before.encode[0] ?? 0);
          r.fedFps = round(after.fed);
          r.sentFps = round(after.fps720);
          r.encodeMs = round(frames0 > 0 ? (encode0 / frames0) * 1000 : undefined);
          r.encodeMsPerSec = round((encodeSec * 1000) / seconds, 0);
        }
        if (bg.length) {
          const sum = (f: (s: Extract<LoadSignal, { kind: 'background' }>) => number) => bg.reduce((a, s) => a + f(s), 0);
          const secs = sum((s) => s.seconds);
          const framesIn = sum((s) => s.input?.frames ?? 0);
          const probes = sum((s) => s.gpu?.probes ?? 0);
          const segProbes = sum((s) => s.gpu?.segProbes ?? 0);
          const rbProbes = sum((s) => s.gpu?.readbackProbes ?? 0);
          const outFrames = sum((s) => s.frames);
          r.inFps = round(framesIn / secs);
          r.outFps = round(outFrames / secs);
          r.inputWait = round(sum((s) => s.input?.inputWaitMs ?? 0) / secs, 0);
          r.write = round(sum((s) => s.input?.writeMs ?? 0) / secs, 0);
          r.writePerFrame = outFrames ? round(sum((s) => s.input?.writeMs ?? 0) / outFrames) : undefined;
          r.gpuComposite = probes ? round(sum((s) => s.gpu?.waitMsTotal ?? 0) / probes) : undefined;
          r.gpuSegment = segProbes ? round(sum((s) => s.gpu?.segWaitMsTotal ?? 0) / segProbes) : undefined;
          r.readback = rbProbes ? round(sum((s) => s.gpu?.readbackMsTotal ?? 0) / rbProbes) : undefined;
          r.frameCreate = outFrames ? round(sum((s) => s.gpu?.frameCreateMsTotal ?? 0) / outFrames, 2) : undefined;
          r.workerLag = round(Math.max(...bg.map((s) => s.gpu?.timerLagMaxMs ?? 0)), 0);
        }
        r.gpuProbe = gpu.n ? round(gpu.sum / gpu.n, 2) : undefined;
        r.cpuProbe = cpu.n ? round(cpu.sum / cpu.n, 2) : undefined;
        collected.push(r);
        setResults([...collected]);
        recordTelemetry('check-phase', { ...r });
      }
      const lines = verdict(collected);
      setConclusion(lines);
      recordTelemetry('check-verdict', { lines });
      setStatus('完了しました。');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      recordTelemetry('check-error', { message });
      setStatus('');
    } finally {
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup();
        } catch {
          // keep cleaning up
        }
      }
      if (previewRef.current) previewRef.current.srcObject = null;
      stopTelemetry();
      setRunning(false);
    }
  }, []);

  const copy = () => {
    const text = JSON.stringify({ userAgent: navigator.userAgent, results, conclusion }, null, 2);
    void navigator.clipboard?.writeText(text).catch(() => {});
  };

  const cols: { key: keyof PhaseResult; label: string }[] = [
    { key: 'fedFps', label: '送信に渡る fps' },
    { key: 'sentFps', label: '送信 fps(720p)' },
    { key: 'inFps', label: 'カメラから読んだ fps' },
    { key: 'writePerFrame', label: '受け渡し ms/コマ' },
    { key: 'inputWait', label: 'カメラ待ち ms/秒' },
    { key: 'gpuComposite', label: 'GPU待ち(合成) ms' },
    { key: 'gpuSegment', label: 'GPU待ち(切り抜き) ms' },
    { key: 'readback', label: '読み戻し ms' },
    { key: 'frameCreate', label: 'コマ作成 ms' },
    { key: 'encodeMs', label: '圧縮 ms/コマ' },
    { key: 'encodeMsPerSec', label: '圧縮合計 ms/秒' },
    { key: 'workerLag', label: 'ワーカー遅れ ms' },
    { key: 'gpuProbe', label: 'GPUプローブ ms' },
    { key: 'cpuProbe', label: 'CPUプローブ ms' },
  ];

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100 px-4 py-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="space-y-2">
          <h1 className="text-xl font-bold">Connect の映像チェック</h1>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            背景エフェクトをオンにしたとき、カメラの映像が相手にスムーズに届くかを約1分半で調べます。通話と同じ処理を、このパソコンの中だけで動かします（映像はどこにも送られません。数値の結果だけ、ログインしていれば記録されます）。
            計測中はこのタブを前面に出したまま、他のアプリはふだん通話するときと同じ状態にしてください。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void run()}
            disabled={running}
            className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold disabled:opacity-50"
          >
            {running ? '計測中…' : 'チェックを始める'}
          </button>
          {results.length > 0 && !running && (
            <button type="button" onClick={copy} className="px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-700 text-sm">
              結果をコピー
            </button>
          )}
          <span className="text-sm text-gray-600 dark:text-gray-400">{status}</span>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <video ref={previewRef} muted playsInline className="w-64 max-w-full rounded-lg bg-black aspect-video" />
        {conclusion.length > 0 && (
          <div className="rounded-lg border border-gray-200 dark:border-gray-800 p-4 space-y-1 text-sm">
            {conclusion.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        )}
        {results.length > 0 && (
          <div className="overflow-x-auto">
            <table className="text-xs border-collapse">
              <thead>
                <tr>
                  <th className="text-left p-2 border-b border-gray-200 dark:border-gray-800">条件</th>
                  {cols.map((c) => (
                    <th key={c.key} className="text-right p-2 border-b border-gray-200 dark:border-gray-800 whitespace-nowrap">
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <tr key={r.name}>
                    <td className="p-2 border-b border-gray-100 dark:border-gray-900 whitespace-nowrap">
                      {PHASES.find((p) => p.name === r.name)?.label}
                    </td>
                    {cols.map((c) => (
                      <td key={c.key} className="text-right p-2 border-b border-gray-100 dark:border-gray-900 tabular-nums">
                        {r[c.key] ?? '-'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
