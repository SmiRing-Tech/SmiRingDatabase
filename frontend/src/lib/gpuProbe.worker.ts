/**
 * Whole-machine GPU contention probe (2026-12-01), the GPU twin of cpuProbe.worker.
 *
 * Machines that lost camera frames spent 47-80ms handing each composited frame to the sender, and
 * it got slower exactly when our compositing and segmentation did. That can be our own GPU work
 * being too much for the GPU, or the GPU being busy with everything else on the machine (the
 * call's other video tiles, decoding, other apps). This tells the two apart: once a second it
 * draws the same small, fixed workload on its own little canvas — nothing to do with the call —
 * and times it to completion (gl.finish). If this slows down too, the GPU as a whole is
 * contended; if it stays at its floor while our waits grow, it's our work.
 *
 * Its own worker and context, so it never waits behind the call's GL work on the same thread.
 * Cost: a 128x128 canvas, a few draws a second — well under 1ms of GPU time on an idle GPU.
 */

const TICK_MS = 1000;
const SIZE = 128;
const DRAWS = 4;

const vertexSource = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

/** A fixed amount of arithmetic per pixel. */
const fragmentSource = `#version 300 es
precision highp float;
uniform float u_seed;
out vec4 color;
void main() {
  vec2 q = gl_FragCoord.xy * 0.01 + u_seed;
  float acc = 0.0;
  for (int i = 0; i < 64; i++) {
    acc += sin(q.x * float(i) + acc) * cos(q.y + float(i) * 0.37);
  }
  color = vec4(fract(acc), 0.0, 0.0, 1.0);
}`;

function setup() {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, preserveDrawingBuffer: false });
  if (!gl) return null;
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  };
  const program = gl.createProgram()!;
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(program);
  gl.viewport(0, 0, SIZE, SIZE);
  return { gl, seed: gl.getUniformLocation(program, 'u_seed') };
}

const ctx = setup();
if (!ctx) {
  self.postMessage({ unavailable: true });
} else {
  let n = 0;
  setInterval(() => {
    if (ctx.gl.isContextLost()) return;
    const t0 = performance.now();
    for (let i = 0; i < DRAWS; i += 1) {
      ctx.gl.uniform1f(ctx.seed, (n += 1) % 97);
      ctx.gl.drawArrays(ctx.gl.TRIANGLES, 0, 3);
    }
    ctx.gl.finish();
    self.postMessage({ gpuMs: performance.now() - t0 });
  }, TICK_MS);
}
