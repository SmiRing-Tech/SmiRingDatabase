import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { r2, BUCKET_NAME } from '../lib/r2';

/**
 * 通話ごとに自動で送られてくる負荷テレメトリ(POST /api/connect/rooms/:roomId/telemetry、
 * frontend/src/lib/connectTelemetry.ts)を R2 から読む。中身は負荷ガバナーの2秒ごとの計測と判断。
 *
 *   npx tsx src/scripts/connectTelemetry.ts days                    … データのある日付(UTC)
 *   npx tsx src/scripts/connectTelemetry.ts summary [YYYY-MM-DD]    … その日の全通話の要約(既定: 今日)
 *   npx tsx src/scripts/connectTelemetry.ts get <YYYY-MM-DD> <セッション> … ../temp/connect-telemetry/ に保存
 *
 * summary の見方: 段階(lv)は「g=カメラを15コマにした / gg=10コマにした(HDのまま、標準に落とす前。2026-11-20 朝より前の g は「背景の切り抜きを10回/秒にした」) / b=背景を標準に落とした / 数字=カメラの段階0-2 / r1,r2=受信の段階
 * (他の人のカメラを軽くしている。r1=小さく表示の人を10fps / r2=大きく表示の人を360p / r3=小さく5fps・大きく10fps・受け取る画面共有も半分のコマ数 / r4=全員180p / r5=大きく表示の人も5fps) / v=自分の画面共有をVP8に切り替えた /
 * h=自分の画面共有を1440pから1080pに下げた / s=自分の画面共有を720pに下げた / p=写真モード（カメラを1〜数秒ごとの静止画に）。2026-11-19より前の記録の x=カメラOFF」。背景の「同じコマのマスク」(2026-11-20から全段階で、自分のマスクのコマだけ送る): bgw=コマを手元に置いた時間(ms) / bgo=自分のコマのマスクで送れた割合(%) / bgx=切り抜きが3秒以上返らず最新のマスクで送ったコマ数(それより前は「置きすぎて最新のマスクで送った」) / bgn=マスクを頼めず送らなかったコマ数 / bgd=マスクが古すぎて送らずに捨てたコマ数 / bgb=背景ワーカーの忙しい方のスレッドの使用率(%、bg-costの判定)。切り抜き: bgs=回数/秒 / bgrt=頼んでからマスクが届くまで(ms) / bgsw=切り抜きワーカー自体の時間(ms)。vch=この計測中にウィンドウの表示⇔裏が切り替わった / sg=切り替え直後のため段階を下げなかった。hr=はっきり余裕がある(すぐ戻す仕組みの判定)。governor-start の startLevel=この通話の開始段階(video/camFps/bgBalanced)、startRemembered=前回の通話から覚えていた段階か(false=記録なしで真ん中から)。action の fast=true=一瞬の重さの後にすぐ戻した。ノイキャンの停止(ah.nc.s): gap=録音チャンクがワーカーに届く間隔の最大(64ms=遅れなし) / inf=推論の最大 / qmin=再生中、処理済みの音が先にどれだけあったかの最小 / fill=処理が遅れて生のマイクの音で埋めた最長(ms)。afm=この計測中に生のマイクで埋めた時間(ms、計測の20%以上で audio-stress) / ah.nc.fl=生の音で埋めた回数(累計) / ur=無音になった回数(累計、0のはず) / prm=今生の音で埋めている。
 * カメラのコマ数(2026-11-21から): 設定=トラックに設定したコマ数 / 入力=カメラから読めたコマ数(背景ONのときだけ) / 送信側へ=送信に渡ったコマ数(media-source) / 送信=送った一番大きい層のコマ数。
 * 入力の間隔=カメラのタイムスタンプの最大の空き。出力待ち=読み込みが出力の詰まりで止まっていた時間(長いと、カメラではなくこちらがコマを取りこぼした可能性)。
 * 読み込みの待ち(2026-11-24から): ciw=カメラの次のコマを待った時間 / cwr=出力トラックへの書き込みにかかった時間(ms/秒)。cow(出力待ち)の中身を切り分ける。
 * GPU(2026-12-01から、1秒に1回 gl.finish で測定): gcw/gcx=合成の後にGPUを待った時間 平均/最大(ms) / gsw/gsx=切り抜きワーカーでマスクを描いた後 / gvf=合成結果から送るコマ(VideoFrame)を作る時間(ms/コマ)。書き込み(cwr)が遅いときにこれが大きければGPUが原因、小さければGPUより後(Chromeの中)。ph=写真モード中(この間は背景のコマ数を判定しない)。
 * 原因の切り分け(2026-12-01から): rbk/rbx=出力のコマをCPU側に読み戻す時間(1秒に1回) 平均/最大ms / wlg=背景ワーカーのタイマー遅れ最大ms / gpa/gpx=通話と無関係な固定のGPU描画の時間(GPU全体の混み具合) / vt/vmp=画面に映っている映像の数と合計Mピクセル / xp=出力の実験の段階(half=半分の大きさ・gap=戻した直後・noseg=切り抜き停止) / bx=実験中のため背景の数値を判定しなかった。output-experiment イベント=実験の結果(段階ごとの平均)。room=connect-check の記録は /dev/connect-check の結果(check-phase / check-verdict)。CPUプローブ(cpa/cpx)は 2026-12-01 から時間で区切る方式(それ以前はほぼ0で使えない)。
 * カメラの圧縮(2026-11-24から): cem=1コマの圧縮時間(一番大きい層) / cel=全レイヤーの圧縮時間の合計(ms/秒) / ccpu=CPUで制限された割合。send-encoder イベント=使われた圧縮器(ソフトウェアかハードウェアか)。
 * 回線の不安定表示(2026-11-21から、networkWarning.ts): nb=そのサンプルの回線が悪い(マイクの損失10%以上か往復1秒以上) / nw=「インターネット接続が不安定です」を表示中。
 * 「重い」理由(reasons)は governorPolicy.ts の classify() が付けたもの。
 * React再描画は通話画面の再描画にかかった画面スレッドの時間(lib/renderMeter.ts)。
 * PC全体のCPUは Compute Pressure API(Chromeのみ)の判定。画面スレッドの数値と違い、デコード・圧縮・
 * GPUプロセス・他のアプリまで含めた「PCそのものが重いか」を表す(余裕/やや混雑/混雑/限界)。
 */

const PREFIX = 'connect-telemetry/';
const OUT_DIR = path.resolve(__dirname, '../../../temp/connect-telemetry');

type Entry = { t: number; type: string } & Record<string, any>;
type Part = { session: string; seq: number; startedAt: number; roomId: string; context?: any; env?: any; entries: Entry[] };

async function listAll(prefix: string, delimiter?: string) {
  const keys: string[] = [];
  const prefixes: string[] = [];
  let token: string | undefined;
  do {
    const page = await r2.send(
      new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: prefix, Delimiter: delimiter, ContinuationToken: token }),
    );
    for (const obj of page.Contents ?? []) if (obj.Key) keys.push(obj.Key);
    for (const p of page.CommonPrefixes ?? []) if (p.Prefix) prefixes.push(p.Prefix);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return { keys, prefixes };
}

async function readPart(key: string): Promise<Part> {
  const res = await r2.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
  const bytes = Buffer.from(await res.Body!.transformToByteArray());
  return JSON.parse(zlib.gunzipSync(bytes).toString('utf8'));
}

async function loadSession(dir: string) {
  const { keys } = await listAll(dir);
  keys.sort();
  const parts = await Promise.all(keys.map(readPart));
  let uploader = '?';
  if (keys[0]) {
    const head = await r2.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: keys[0] }));
    uploader = decodeURIComponent(head.Metadata?.uploader ?? '?');
  }
  const first = parts[0];
  const withEnv = parts.find((p) => p.env);
  return {
    dir: dir.split('/').filter(Boolean).pop(),
    uploader,
    session: first?.session,
    roomId: first?.roomId,
    startedAt: first?.startedAt,
    context: parts.find((p) => p.context)?.context,
    env: withEnv?.env,
    missingParts: parts.length ? parts[parts.length - 1].seq + 1 - parts.length : 0,
    entries: parts.flatMap((p) => p.entries).sort((a, b) => a.t - b.t),
  };
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function describeEnv(env: any) {
  if (!env) return '?';
  const ua = String(env.userAgent ?? '');
  const browser = ua.match(/(Edg|Chrome|Firefox|Version)\/[\d.]+/)?.[0]?.replace('Version', 'Safari') ?? '?';
  const os = env.platform ?? ua.match(/\(([^;)]+)/)?.[1] ?? '?';
  return `${browser} | ${os} | cores ${env.cpuCores ?? '?'} | mem ${env.deviceMemoryGB ?? '?'}GB | ${env.gpu?.renderer ?? '?'}`;
}

function summarize(s: Awaited<ReturnType<typeof loadSession>>) {
  const samples = s.entries.filter((e) => e.type === 'sample');
  const actions = s.entries.filter((e) => e.type === 'action');
  const mode = s.entries.find((e) => e.type === 'governor-start')?.mode ?? s.context?.mode ?? '?';
  const minutes = samples.length ? (samples[samples.length - 1].t - samples[0].t) / 60_000 : 0;
  const levelTime: Record<string, number> = {};
  const reasonCount: Record<string, number> = {};
  let overloaded = 0;
  let visible = 0;
  const max = { enc: 0, lag: 0, lt: 0, bgc: 0 };
  let minBgRatio = Infinity;
  let audioStressed = 0;
  let audioChunks = 0;
  let audioPass = 0;
  let audioUnderruns = 0;
  const net = { n: 0, up: 0, upMax: 0, down: 0, downMax: 0, bweN: 0, bwe: 0, bweMin: Infinity, rttMax: 0 };
  const share = { n: 0, heights: {} as Record<string, number>, bwLimited: 0, cpuLimited: 0, kbps: 0 };
  const lev = { n: 0, gain: 0, atMax: 0, speaking: 0, floor: 0, floorN: 0, speech: 0, speechN: 0 };
  const react = { samples: 0, perSec: 0, msPerSec: 0, maxMsPerSec: 0, maxPass: 0 };
  const recv = { samples: 0, maxStreams: 0, fps: 0, decodeMax: 0, decodeSum: 0, decodeN: 0, dropped: 0, freezes: 0, maxHeight: 0 };
  // Whole-machine CPU pressure (Chromium only), counted for hidden windows too: it's the machine, not the tab.
  const cpu = [0, 0, 0, 0];
  // CPU probe (same fixed work every second in a worker), page frame pacing, frame gaps after the background effect.
  const probe: number[] = [];
  let probeLateMax = 0;
  const raf = { n: 0, fps: 0, stalls100: 0, maxGap: 0 };
  const bgg = { n: 0, over200: 0, max: 0 };
  // Camera frame rates along the way (camera on): set / read from the camera / fed to the sender / sent.
  const camFps = { n: 0, ccf: 0, ccfN: 0, cin: 0, cinN: 0, csf: 0, csfN: 0, cf: 0, cfN: 0, gapMax: 0, waitMax: 0, inWait: 0, write: 0, waitN: 0, enc: 0, encLoad: 0, encN: 0, cpuLim: 0, gcw: 0, gcwN: 0, gcx: 0, gsw: 0, gswN: 0, gsx: 0, gvf: 0, gvfN: 0, rbk: 0, rbkN: 0, rbx: 0, wlg: 0 };
  // Independent GPU probe and the videos on the page (2026-12-01).
  const gpuProbe = { n: 0, sum: 0, max: 0, tiles: 0, tilesMax: 0, mp: 0, mpMax: 0, tn: 0 };
  const netWarn = { bad: 0, shown: 0 };
  // Per received video, by sender: [peer#, c|s, fps, freezes, frozen ms, height].
  const peerNames = new Map<number, string>();
  for (const e of s.entries) if (e.type === 'peer') peerNames.set(e.i, e.name || String(e.identity).slice(0, 8));
  const streams = new Map<string, { n: number; fps: number; freezes: number; frozenMs: number }>();
  // Received audio, by sender: [peer#, m|o, loss%, concealed%, events, stretched%, jitter, jb ms, dBFS].
  // Only windows where the sender was audible (> -60dBFS) count toward the averages.
  const audioIn = new Map<string, { n: number; loss: number; conceal: number; concealMax: number; bad: number; stretch: number; jb: number; jbN: number }>();
  // Our own mic as the server sees it: [loss%, jitter ms, kbps].
  const micOut = { n: 0, loss: 0, lossMax: 0, jitterMax: 0 };
  // Noise cancellation in/out levels (ah.nc.w), windows with clear speech vs all.
  const nz = { n: 0, inFl: 0, outFl: 0, noiseCut: 0, noiseCutN: 0, sp: 0, inSp: 0, snr: 0, speechCut: 0, speechCutN: 0 };
  for (const e of samples) {
    for (const [peer, src, loss, conceal, , stretch, , jb, db] of e.ra ?? []) {
      if (typeof db !== 'number' || db < -60) continue;
      const key = `${peerNames.get(peer) ?? `#${peer}`}${src === 'o' ? '(その他の音声)' : ''}`;
      const a = audioIn.get(key) ?? { n: 0, loss: 0, conceal: 0, concealMax: 0, bad: 0, stretch: 0, jb: 0, jbN: 0 };
      a.n += 1;
      a.loss += loss ?? 0;
      a.conceal += conceal ?? 0;
      a.concealMax = Math.max(a.concealMax, conceal ?? 0);
      if ((conceal ?? 0) >= 5) a.bad += 1;
      a.stretch += stretch ?? 0;
      if (typeof jb === 'number') {
        a.jb += jb;
        a.jbN += 1;
      }
      audioIn.set(key, a);
    }
    if (Array.isArray(e.ma) && typeof e.ma[0] === 'number') {
      micOut.n += 1;
      micOut.loss += e.ma[0];
      micOut.lossMax = Math.max(micOut.lossMax, e.ma[0]);
      micOut.jitterMax = Math.max(micOut.jitterMax, e.ma[1] ?? 0);
    }
    const w = e.ah?.nc?.w;
    if (w && e.ah?.mic) {
      nz.n += 1;
      nz.inFl += w.inFl;
      nz.outFl += w.outFl;
      if (typeof w.noiseCut === 'number') {
        nz.noiseCut += w.noiseCut;
        nz.noiseCutN += 1;
      }
      if (typeof w.speechCut === 'number') {
        nz.sp += 1;
        nz.inSp += w.inSp;
        nz.snr += w.inSp - w.inFl;
        nz.speechCut += w.speechCut;
        nz.speechCutN += 1;
      }
    }
    levelTime[e.lv] = (levelTime[e.lv] ?? 0) + 1;
    if (typeof e.cpu === 'number' && cpu[e.cpu] !== undefined) cpu[e.cpu] += 1;
    if (typeof e.cpa === 'number') probe.push(e.cpa);
    probeLateMax = Math.max(probeLateMax, e.cpl ?? 0);
    if (typeof e.gpa === 'number' && e.vis !== 0) {
      gpuProbe.n += 1;
      gpuProbe.sum += e.gpa;
      gpuProbe.max = Math.max(gpuProbe.max, e.gpx ?? e.gpa);
    }
    if (typeof e.vt === 'number' && e.vis !== 0) {
      gpuProbe.tn += 1;
      gpuProbe.tiles += e.vt;
      gpuProbe.tilesMax = Math.max(gpuProbe.tilesMax, e.vt);
      gpuProbe.mp += e.vmp ?? 0;
      gpuProbe.mpMax = Math.max(gpuProbe.mpMax, e.vmp ?? 0);
    }
    if (e.nb) netWarn.bad += 1;
    if (e.nw) netWarn.shown += 1;
    if (e.cam === 1) {
      camFps.n += 1;
      for (const k of ['ccf', 'cin', 'csf', 'cf'] as const) {
        if (typeof e[k] === 'number') {
          camFps[k] += e[k];
          camFps[`${k}N` as 'ccfN' | 'cinN' | 'csfN' | 'cfN'] += 1;
        }
      }
      camFps.gapMax = Math.max(camFps.gapMax, e.cig ?? 0);
      camFps.waitMax = Math.max(camFps.waitMax, e.cow ?? 0);
      if (typeof e.cow === 'number') {
        camFps.waitN += 1;
        camFps.inWait += e.ciw ?? 0;
        camFps.write += e.cwr ?? 0;
      }
      if (typeof e.gcw === 'number') {
        camFps.gcw += e.gcw;
        camFps.gcwN += 1;
        camFps.gcx = Math.max(camFps.gcx, e.gcx ?? 0);
      }
      if (typeof e.gsw === 'number') {
        camFps.gsw += e.gsw;
        camFps.gswN += 1;
        camFps.gsx = Math.max(camFps.gsx, e.gsx ?? 0);
      }
      if (typeof e.gvf === 'number') {
        camFps.gvf += e.gvf;
      }
      if (typeof e.rbk === 'number') {
        camFps.rbk += e.rbk;
        camFps.rbkN += 1;
        camFps.rbx = Math.max(camFps.rbx, e.rbx ?? 0);
      }
      if (typeof e.wlg === 'number') {
        camFps.wlg = Math.max(camFps.wlg, e.wlg);
        camFps.gvfN += 1;
      }
      if (typeof e.cel === 'number') {
        camFps.encN += 1;
        camFps.enc += e.cem ?? 0;
        camFps.encLoad += e.cel;
        camFps.cpuLim += e.ccpu ?? 0;
      }
    }
    if (typeof e.bgg === 'number') {
      bgg.n += 1;
      if (e.bgg >= 200) bgg.over200 += 1;
      bgg.max = Math.max(bgg.max, e.bgg);
    }
    for (const [peer, src, fps, freezes, frozenMs] of e.rs ?? []) {
      const key = `${peerNames.get(peer) ?? `#${peer}`}${src === 's' ? '(画面共有)' : ''}`;
      const st = streams.get(key) ?? { n: 0, fps: 0, freezes: 0, frozenMs: 0 };
      st.n += 1;
      st.fps += fps ?? 0;
      st.freezes += freezes ?? 0;
      st.frozenMs += frozenMs ?? 0;
      streams.set(key, st);
    }
    if (e.vis !== 0 && typeof e.raf === 'number') {
      raf.n += 1;
      raf.fps += e.raf;
      if ((e.rafx ?? 0) >= 100) raf.stalls100 += 1;
      raf.maxGap = Math.max(raf.maxGap, e.rafx ?? 0);
    }
    if (e.vis === 0) continue;
    visible += 1;
    if (e.p === 'overloaded') overloaded += 1;
    for (const r of e.r ?? []) reasonCount[r] = (reasonCount[r] ?? 0) + 1;
    max.enc = Math.max(max.enc, e.enc ?? 0);
    max.lag = Math.max(max.lag, e.lag ?? 0);
    max.lt = Math.max(max.lt, e.lt ?? 0);
    max.bgc = Math.max(max.bgc, e.bgc ?? 0);
    if (e.bgf !== undefined && e.bge) minBgRatio = Math.min(minBgRatio, e.bgf / e.bge);
    audioChunks += e.ac ?? 0;
    audioStressed += e.as ?? 0;
    audioPass += e.ap ?? 0;
    audioUnderruns += e.au ?? 0;
    if (e.up !== undefined || e.down !== undefined) {
      net.n += 1;
      net.up += e.up ?? 0;
      net.upMax = Math.max(net.upMax, e.up ?? 0);
      net.down += e.down ?? 0;
      net.downMax = Math.max(net.downMax, e.down ?? 0);
      if (e.bwe !== undefined) {
        net.bweN += 1;
        net.bwe += e.bwe;
        net.bweMin = Math.min(net.bweMin, e.bwe);
      }
      net.rttMax = Math.max(net.rttMax, e.rtt ?? 0);
    }
    if (e.sh && e.shh) {
      share.n += 1;
      const bucket = e.shh >= 1000 ? '1080p級' : e.shh >= 700 ? '720p級' : e.shh >= 500 ? '540p級' : e.shh >= 300 ? '360p級' : '〜240p';
      share.heights[bucket] = (share.heights[bucket] ?? 0) + 1;
      share.bwLimited += e.sbw ?? 0;
      share.cpuLimited += e.scpu ?? 0;
      share.kbps += e.sk ?? 0;
    }
    if (e.lg !== undefined && e.lsp) {
      // Only windows with some speech: muted / silent stretches say nothing about the gain needed.
      lev.n += 1;
      lev.gain += e.lg;
      if (e.lgx >= 11.5) lev.atMax += 1;
      lev.speaking += e.lsp;
      if (e.lfl !== undefined) {
        lev.floor += e.lfl;
        lev.floorN += 1;
      }
      if (e.lsd !== undefined) {
        lev.speech += e.lsd;
        lev.speechN += 1;
      }
    }
    if (e.rr) {
      react.samples += 1;
      react.perSec += e.rr;
      react.msPerSec += e.rms ?? 0;
      react.maxMsPerSec = Math.max(react.maxMsPerSec, e.rms ?? 0);
      react.maxPass = Math.max(react.maxPass, e.rmax ?? 0);
    }
    if (e.rv) {
      recv.samples += 1;
      recv.maxStreams = Math.max(recv.maxStreams, e.rv);
      recv.fps += e.rfps ?? 0;
      if (e.rdec !== undefined) {
        recv.decodeMax = Math.max(recv.decodeMax, e.rdec);
        recv.decodeSum += e.rdec;
        recv.decodeN += 1;
      }
      recv.dropped += (e.rdrop ?? 0) * 2;
      recv.freezes += e.rfrz ?? 0;
      recv.maxHeight = Math.max(recv.maxHeight, e.rh ?? 0);
    }
  }
  const decoders = s.entries.filter((e) => e.type === 'decoder').map((e) => `${e.impl}${e.powerEfficient ? '(HW)' : ''}`);
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '-');
  const start = s.startedAt ? new Date(s.startedAt).toISOString().slice(11, 16) : '?';
  console.log(`\n■ ${s.uploader}  ${start}UTC  ${minutes.toFixed(1)}分  mode=${mode}  room=${s.roomId}${s.missingParts ? `  (欠けたパート ${s.missingParts})` : ''}`);
  console.log(`  端末: ${describeEnv(s.env)}`);
  console.log(`  保存するには: get ${s.dir}`);
  console.log(
    `  重い判定: ${pct(overloaded, visible)} (表示中のサンプル ${visible}) 理由: ${
      Object.entries(reasonCount).map(([k, v]) => `${k}×${v}`).join(' ') || 'なし'
    }`,
  );
  console.log(
    `  最大値: 圧縮CPU不足 ${Math.round(max.enc * 100)}% | 画面スレッド遅れ ${max.lag}ms | 長いタスク ${max.lt}ms/s | 背景1コマ ${max.bgc}ms | 背景の処理率 最低 ${
      minBgRatio === Infinity ? '-' : `${Math.round(minBgRatio * 100)}%`
    }`,
  );
  const cpuN = cpu.reduce((a, b) => a + b, 0);
  console.log(
    cpuN
      ? `  PC全体のCPU: 余裕 ${pct(cpu[0], cpuN)} / やや混雑 ${pct(cpu[1], cpuN)} / 混雑 ${pct(cpu[2], cpuN)} / 限界 ${pct(cpu[3], cpuN)}`
      : '  PC全体のCPU: (記録なし。Chrome以外か、この記録より前の版)',
  );
  if (probe.length >= 10) {
    // The session's own floor: the work never runs faster than on an idle machine.
    const sorted = [...probe].sort((a, b) => a - b);
    const floor = Math.max(0.1, sorted[Math.floor(sorted.length * 0.05)]);
    const ratio = (q: number) => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] / floor).toFixed(1);
    const slow = probe.filter((v) => v >= floor * 2).length;
    console.log(
      `  CPUの空き(プローブ): 基準 ${floor.toFixed(1)}ms | 中央値 ×${ratio(0.5)} 95% ×${ratio(0.95)} 最大 ×${ratio(1)} | 基準の2倍以上かかった区間 ${pct(slow, probe.length)} | タイマー遅れ 最大${probeLateMax}ms`,
    );
  }
  if (raf.n) {
    console.log(`  画面のコマ(表示中): 平均${Math.round(raf.fps / raf.n)}fps | 100ms以上止まった区間 ${pct(raf.stalls100, raf.n)} | 最長 ${raf.maxGap}ms`);
  }
  if (bgg.n) {
    console.log(`  送ったカメラのコマ間隔(背景処理の後): 200ms以上空いた区間 ${pct(bgg.over200, bgg.n)} | 最長 ${bgg.max}ms`);
  }
  if (camFps.ccfN + camFps.cinN + camFps.csfN) {
    const avg = (sum: number, n: number) => (n ? (sum / n).toFixed(1) : '-');
    console.log(
      `  カメラのコマ数(カメラON中の平均): 設定 ${avg(camFps.ccf, camFps.ccfN)} → 入力 ${avg(camFps.cin, camFps.cinN)} → 送信側へ ${avg(camFps.csf, camFps.csfN)} → 送信 ${avg(
        camFps.cf,
        camFps.cfN,
      )}fps | 入力の間隔 最長${Math.round(camFps.gapMax)}ms | 出力待ち 最大${Math.round(camFps.waitMax)}ms/秒`,
    );
    if (camFps.waitN) {
      console.log(
        `  　読み込みの待ち(平均ms/秒): カメラのコマ待ち ${(camFps.inWait / camFps.waitN).toFixed(0)} | 出力への書き込み ${(camFps.write / camFps.waitN).toFixed(0)}（カメラ待ちが大きい=カメラが律速、書き込みが大きい=送信側が律速）`,
      );
    }
    if (camFps.gcwN || camFps.gswN) {
      const a = (sum: number, n: number) => (n ? (sum / n).toFixed(1) : '-');
      console.log(
        `  　GPUの待ち(1秒に1回測定): 合成の後 平均${a(camFps.gcw, camFps.gcwN)}ms 最大${Math.round(camFps.gcx)}ms | 切り抜きの後 平均${a(camFps.gsw, camFps.gswN)}ms 最大${Math.round(camFps.gsx)}ms | 送るコマを作る ${a(camFps.gvf, camFps.gvfN)}ms/コマ | 読み戻し 平均${a(camFps.rbk, camFps.rbkN)}ms 最大${Math.round(camFps.rbx)}ms | 背景ワーカーのタイマー遅れ 最大${Math.round(camFps.wlg)}ms`,
      );
    }
    if (camFps.encN) {
      console.log(
        `  　カメラの圧縮: 1コマ ${(camFps.enc / camFps.encN).toFixed(1)}ms | 全レイヤー合計 ${(camFps.encLoad / camFps.encN).toFixed(0)}ms/秒(1000=コア1つ全部) | CPUで制限された割合 ${((camFps.cpuLim / camFps.encN) * 100).toFixed(0)}%`,
      );
    }
  }
  if (netWarn.bad || netWarn.shown) {
    console.log(`  回線: 悪いサンプル ${netWarn.bad}回 | 「接続が不安定」を表示 ${((netWarn.shown * 2) / 60).toFixed(1)}分`);
  }
  if (streams.size) {
    const rows = [...streams.entries()]
      .sort((a, b) => b[1].freezes / b[1].n - a[1].freezes / a[1].n)
      .map(([k, v]) => `${k} ${Math.round(v.fps / v.n)}fps 固まり${((v.freezes / v.n) * 30).toFixed(1)}回/分 止まっていた${Math.round(v.frozenMs / (v.n * 20))}%`);
    console.log(`  受信した映像(送り手ごと): ${rows.join(' | ')}`);
  }
  if (nz.n) {
    console.log(
      `  ノイズキャンセル(マイクON中): 部屋のノイズ(処理前) 平均${(nz.inFl / nz.n).toFixed(0)}dBFS → 処理後 ${(nz.outFl / nz.n).toFixed(0)}dBFS | ノイズの削減 ${
        nz.noiseCutN ? (nz.noiseCut / nz.noiseCutN).toFixed(0) : '-'
      }dB | 話している区間 ${nz.sp}件: 声(処理前) ${nz.sp ? (nz.inSp / nz.sp).toFixed(0) : '-'}dBFS・声とノイズの差 ${nz.sp ? (nz.snr / nz.sp).toFixed(0) : '-'}dB・声から削った量 ${
        nz.speechCutN ? (nz.speechCut / nz.speechCutN).toFixed(0) : '-'
      }dB`,
    );
  }
  if (gpuProbe.n || gpuProbe.tn) {
    console.log(
      `  GPUプローブ(通話と無関係な固定の描画、表示中): 平均${gpuProbe.n ? (gpuProbe.sum / gpuProbe.n).toFixed(2) : '-'}ms 最大${gpuProbe.max.toFixed(1)}ms | 画面の映像 平均${
        gpuProbe.tn ? (gpuProbe.tiles / gpuProbe.tn).toFixed(1) : '-'
      }個(最大${gpuProbe.tilesMax}) ${gpuProbe.tn ? (gpuProbe.mp / gpuProbe.tn).toFixed(1) : '-'}Mピクセル(最大${gpuProbe.mpMax.toFixed(1)})`,
    );
  }
  if (micOut.n) {
    console.log(`  自分のマイクの送信(サーバー側で見た値): パケット損失 平均${(micOut.loss / micOut.n).toFixed(1)}% 最大${micOut.lossMax}% | ゆらぎ 最大${micOut.jitterMax}ms`);
  }
  if (audioIn.size) {
    const rows = [...audioIn.entries()]
      .sort((a, b) => b[1].conceal / b[1].n - a[1].conceal / a[1].n)
      .map(
        ([k, v]) =>
          `${k} 補間${(v.conceal / v.n).toFixed(1)}%(最大${v.concealMax}%, 5%以上の区間${pct(v.bad, v.n)}) 損失${(v.loss / v.n).toFixed(1)}% 伸縮${(v.stretch / v.n).toFixed(1)}% バッファ${
            v.jbN ? Math.round(v.jb / v.jbN) : '-'
          }ms`,
      );
    console.log(`  受信した音声(送り手ごと、聞こえていた区間): ${rows.join(' | ')}`);
  }
  console.log(`  音声: 最軽量/素通し ${pct(audioStressed, audioChunks)}  素通し ${audioPass}  再生の途切れ ${audioUnderruns}`);
  console.log(
    recv.samples
      ? `  受信: 最大${recv.maxStreams}本 平均${(recv.fps / recv.samples).toFixed(1)}fps | デコード 平均${
          recv.decodeN ? (recv.decodeSum / recv.decodeN).toFixed(1) : '-'
        }ms 最大${recv.decodeMax}ms/コマ | 取りこぼし ${Math.round(recv.dropped)}コマ | 固まり ${recv.freezes}回 | 最大${recv.maxHeight}p | デコーダ ${decoders.join(', ') || '?'}`
      : '  受信: (映像の受信なし)',
  );
  console.log(
    net.n
      ? `  回線: 上り 平均${Math.round(net.up / net.n)} 最大${net.upMax}kbps | 下り 平均${Math.round(net.down / net.n)} 最大${net.downMax}kbps | 上りの推定帯域 平均${
          net.bweN ? Math.round(net.bwe / net.bweN) : '-'
        } 最低${net.bweMin === Infinity ? '-' : net.bweMin}kbps | 往復 最大${net.rttMax}ms`
      : '  回線: (記録なし)',
  );
  if (share.n) {
    console.log(
      `  画面共有の送信: ${Object.entries(share.heights).map(([k, v]) => `${k} ${((v * 2) / 60).toFixed(1)}分`).join(' / ')} | 平均${Math.round(
        share.kbps / share.n,
      )}kbps | 回線で制限 ${Math.round((share.bwLimited / share.n) * 100)}% CPUで制限 ${Math.round((share.cpuLimited / share.n) * 100)}%`,
    );
  }
  console.log(
    lev.n
      ? `  レベラー(話している区間): 平均+${(lev.gain / lev.n).toFixed(1)}dB | 上限(+12dB)に達した区間 ${Math.round((lev.atMax / lev.n) * 100)}% | 声の大きさ 平均${
          lev.speechN ? (lev.speech / lev.speechN).toFixed(1) : '-'
        }dBFS | 無音時のノイズ 平均${lev.floorN ? (lev.floor / lev.floorN).toFixed(1) : '-'}dBFS`
      : '  レベラー: (記録なし)',
  );
  console.log(
    react.samples
      ? `  React再描画: 平均${(react.perSec / visible).toFixed(1)}回/秒 ${(react.msPerSec / visible).toFixed(1)}ms/秒 | 最大 ${react.maxMsPerSec}ms/秒 | 1回の最長 ${react.maxPass}ms`
      : '  React再描画: (記録なし)',
  );
  console.log(`  段階ごとの時間: ${Object.entries(levelTime).map(([k, v]) => `${k}:${((v * 2) / 60).toFixed(1)}分`).join(' ')}`);
  // The governor's actions and the call's own state changes/events, in time order.
  for (const e of s.entries) {
    const at = s.startedAt ? `${((e.t - s.startedAt) / 60_000).toFixed(1)}分` : '?';
    if (e.type === 'output-experiment') {
      const f = (p: any) =>
        p ? `受け渡し${p.writePerFrame ?? '-'}ms/コマ 読んだ${p.inFps ?? '-'}fps 送信へ${p.fedFps ?? '-'}fps GPU待ち${p.gpuComposite ?? '-'}/${p.gpuSegment ?? '-'}ms 読み戻し${p.readback ?? '-'}ms GPUプローブ${p.gpuProbe ?? '-'}ms` : '-';
      console.log(`  ◆ ${at} 出力の実験${e.aborted ? `（中断: ${e.aborted}）` : ''}`);
      console.log(`      ふだん: ${f(e.base)}`);
      console.log(`      半分の大きさ: ${f(e.half)}`);
      console.log(`      切り抜き停止: ${f(e.noseg)}`);
    } else if (e.type === 'check-phase') {
      console.log(`  ◇ /dev/connect-check ${e.name}: ${JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => !['t', 'type', 'name'].includes(k))))}`);
    } else if (e.type === 'check-verdict') {
      console.log(`  ◇ 判定: ${(e.lines ?? []).join(' / ')}`);
    } else if (e.type === 'send-encoder') {
      console.log(`    ${at} 送信の圧縮器(${e.source}): ${e.implementation}${e.powerEfficient === undefined ? '' : e.powerEfficient ? ' (省電力=ハードウェア)' : ' (ソフトウェア)'}`);
    } else if (e.type === 'network-warning') {
      console.log(`  ⚠ ${at} 接続が不安定の表示 ${e.shown ? 'ON' : 'OFF'} (マイク損失 ${e.micLossPct ?? '-'}% 往復 ${e.rttMs !== undefined ? Math.round(e.rttMs) : '-'}ms)`);
    } else if (e.type === 'action') {
      console.log(`  → ${at} ${JSON.stringify(e.action)} ${e.applied ? '実行' : '(判断のみ)'} 理由: ${(e.reasons ?? []).join('+')}`);
    } else if (e.type === 'state' && !['participants', 'pageVisible', 'cpuPressure', 'connectionQuality'].includes(e.key)) {
      console.log(`    ${at} ${e.key}: ${JSON.stringify(e.from)} → ${JSON.stringify(e.to)}`);
    } else if (e.type.startsWith('event:') && e.type !== 'event:load-governor') {
      const { t: _t, type, ...data } = e;
      console.log(`    ${at} ${type.slice(6)} ${Object.keys(data).length ? JSON.stringify(data) : ''}`);
    }
  }
}

async function main() {
  const [command, a, b] = process.argv.slice(2);
  if (command === 'days') {
    const { prefixes } = await listAll(PREFIX, '/');
    console.log(prefixes.map((p) => p.slice(PREFIX.length, -1)).join('\n') || '(まだありません)');
    return;
  }
  if (command === 'summary') {
    const day = a ?? today();
    const { prefixes } = await listAll(`${PREFIX}${day}/`, '/');
    if (prefixes.length === 0) console.log(`(${day} のテレメトリはありません)`);
    for (const dir of prefixes) summarize(await loadSession(dir));
    return;
  }
  if (command === 'get' && a && b) {
    const session = await loadSession(`${PREFIX}${a}/${b.replace(/\/$/, '')}/`);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const out = path.join(OUT_DIR, `${b.replace(/[^\w-]/g, '_')}.json`);
    fs.writeFileSync(out, JSON.stringify(session, null, 1));
    console.log(`保存しました: ${out}`);
    return;
  }
  console.log('usage: connectTelemetry.ts days | summary [YYYY-MM-DD] | get <YYYY-MM-DD> <セッション>');
  process.exitCode = 1;
}

main().catch((e) => {
  console.error('❌', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
