// Shared WebGL2 renderer for the liquid-glass controls.
//
// One offscreen WebGL2 context draws every glass lens and copies the result into the
// control's own 2D <canvas>, so many controls never hit the browser's WebGL context
// limit. The render loop only runs while a spring moves or a view is dirty; at rest it
// stops completely (no GPU/CPU cost while the timeline plays).

export type Rgb = readonly [number, number, number];

/** One frame of one glass lens. Lengths are CSS px, origin = the view canvas's top-left. */
export interface LensFrame {
  cx: number;
  cy: number;
  hx: number;
  hy: number;
  radius: number;
  /** Width of the bezel band that bends the backdrop. */
  bevel: number;
  /** How far (px) the backdrop is pulled at the very rim. */
  refract: number;
  dispersion: number;
  /** 0 = perfectly clear, 1 = fully frosted. */
  frost: number;
  /** Opacity of the tint colour laid over the glass (1 = flat coloured pill). */
  tintAlpha: number;
  tint: Rgb;
  /** Rim light strength, 0-1. */
  rim: number;
  /** Drop shadow opacity, 0-1. */
  shadow: number;
  shadowSoft: number;
  shadowOffset: number;
  /** `true`: paint the backdrop texture outside the lens too (slider/switch tracks). */
  full: boolean;
}

export interface GlassView {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  /** Backdrop painted by the control (device pixels, same size as `canvas`). */
  back: HTMLCanvasElement | null;
  /** True when `back` has updated pixels waiting to be uploaded to `texture`; cleared only by GlassEngine.uploadBackdrop. */
  backDirty: boolean;
  dirty: boolean;
  texture: WebGLTexture | null;
  /** Advance springs; return true while anything still moves. */
  step(dt: number, reducedMotion: boolean): boolean;
  /** Current lens, or null to clear the canvas. */
  frame(): LensFrame | null;
}

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uSize;
uniform float uDpr;
uniform vec4 uBox;     // cx cy hx hy
uniform vec4 uShape;   // radius bevel refract dispersion
uniform vec4 uMat;     // frost tintAlpha rim shadow
uniform vec4 uMat2;    // shadowSoft full shadowOffset 0
uniform vec3 uTint;
uniform sampler2D uBack;
out vec4 outColor;

float sdBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
vec4 backAt(vec2 px, float lod) {
  return textureLod(uBack, px * uDpr / uSize, lod);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y) / uDpr;
  vec2 p = px - uBox.xy;
  float r = min(uShape.x, min(uBox.z, uBox.w));
  float d = sdBox(p, uBox.zw, r);
  float cov = 1.0 - smoothstep(-0.6, 0.6, d);

  vec4 outside = uMat2.y > 0.5 ? backAt(px, 0.0) : vec4(0.0);
  float ds = sdBox(p - vec2(0.0, uMat2.z), uBox.zw, r);
  float shadowA = uMat.w * exp(-max(ds, 0.0) / max(uMat2.x, 0.001)) * (1.0 - cov);

  vec4 rest = outside * (1.0 - cov);
  rest += vec4(0.0, 0.0, 0.0, shadowA) * (1.0 - rest.a);
  if (cov <= 0.0) { outColor = rest; return; }

  float depth = max(-d, 0.0);
  float t = clamp(depth / max(uShape.y, 0.001), 0.0, 1.0);
  float f = 1.0 - sqrt(max(0.0, 1.0 - (1.0 - t) * (1.0 - t)));
  vec2 e = vec2(0.75, 0.0);
  vec2 g = vec2(sdBox(p + e.xy, uBox.zw, r) - sdBox(p - e.xy, uBox.zw, r),
                sdBox(p + e.yx, uBox.zw, r) - sdBox(p - e.yx, uBox.zw, r));
  vec2 n = g / max(length(g), 1e-5);

  float pull = f * uShape.z;
  vec4 cR = backAt(px - n * pull * (1.0 + uShape.w), 0.0);
  vec4 cG = backAt(px - n * pull, 0.0);
  vec4 cB = backAt(px - n * pull * (1.0 - uShape.w), 0.0);
  vec4 sharp = vec4(cR.r, cG.g, cB.b, max(cR.a, max(cG.a, cB.a)));
  vec4 frosted = backAt(px, 1.0 + uMat.x * 3.0);
  vec4 body = mix(sharp, frosted, uMat.x);

  vec3 rgb = body.rgb * (1.0 - uMat.y) + uTint * uMat.y;
  float a = body.a * (1.0 - uMat.y) + uMat.y;

  float glow = pow(1.0 - t, 3.0) * 0.10 * uMat.z;
  rgb += vec3(glow);
  a = max(a, glow);

  vec2 L = normalize(vec2(-0.6, -0.8));
  float facing = abs(dot(n, L));
  float band = 1.0 - smoothstep(0.0, 1.5, depth);
  float spec = uMat.z * pow(facing, 1.6) * band;
  float hair = (1.0 - smoothstep(0.0, 0.7, depth)) * 0.18 * uMat.z;
  float rim = clamp(spec + hair, 0.0, 1.0);
  rgb = vec3(rim) + rgb * (1.0 - rim);
  a = rim + a * (1.0 - rim);

  vec4 lens = vec4(rgb, a) * cov;
  outColor = lens + rest * (1.0 - lens.a);
}`;

export class GlassEngine {
  readonly gl: WebGL2RenderingContext;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly program: WebGLProgram;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private readonly blank: WebGLTexture;
  private readonly views = new Set<GlassView>();
  private raf = 0;
  private last = 0;
  private lost = false;
  private readonly reduced: MediaQueryList | null;

  private constructor(
    gl: WebGL2RenderingContext,
    glCanvas: HTMLCanvasElement,
    program: WebGLProgram,
    blank: WebGLTexture,
  ) {
    this.gl = gl;
    this.glCanvas = glCanvas;
    this.program = program;
    this.blank = blank;
    this.reduced =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    for (const name of ['uSize', 'uDpr', 'uBox', 'uShape', 'uMat', 'uMat2', 'uTint', 'uBack']) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }
    glCanvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.lost = true;
      this.stop();
      window.dispatchEvent(new CustomEvent('zrjd-glass-context-lost'));
    });
  }

  static create(): GlassEngine | null {
    if (typeof document === 'undefined' || typeof window === 'undefined') return null;
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        preserveDrawingBuffer: false,
      });
      if (!gl) return null;
      const compile = (type: number, source: string): WebGLShader | null => {
        const shader = gl.createShader(type);
        if (!shader) return null;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
      };
      const vs = compile(gl.VERTEX_SHADER, VERTEX);
      const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
      if (!vs || !fs) return null;
      const program = gl.createProgram();
      if (!program) return null;
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
      const blank = gl.createTexture();
      if (!blank) return null;
      gl.bindTexture(gl.TEXTURE_2D, blank);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([0, 0, 0, 0]),
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return new GlassEngine(gl, canvas, program, blank);
    } catch {
      return null;
    }
  }

  get available(): boolean {
    return !this.lost;
  }

  add(view: GlassView): void {
    this.views.add(view);
    view.dirty = true;
    this.wake();
  }

  remove(view: GlassView): void {
    this.views.delete(view);
    if (view.texture && !this.lost) {
      try {
        this.gl.deleteTexture(view.texture);
      } catch {
        // ignore WebGL cleanup failures
      }
    }
    view.texture = null;
  }

  /** Ask for another frame (a view changed or a spring was kicked). */
  wake(): void {
    if (this.raf || this.lost || typeof window === 'undefined') return;
    this.last = 0;
    this.raf = window.requestAnimationFrame(this.tick);
  }

  private stop(): void {
    if (this.raf && typeof window !== 'undefined') window.cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    if (this.lost) return;
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    const budgetStart = typeof performance !== 'undefined' ? performance.now() : now;
    const FRAME_RENDER_BUDGET_MS = 6;
    let renderedCount = 0;
    let busy = false;
    const reducedMotion = Boolean(this.reduced?.matches);
    for (const view of this.views) {
      if (!view.canvas.isConnected) continue;
      const moving = view.step(dt, reducedMotion);
      if (moving) busy = true;
      if (moving || view.dirty) {
        if (
          renderedCount > 0 &&
          typeof performance !== 'undefined' &&
          performance.now() - budgetStart >= FRAME_RENDER_BUDGET_MS
        ) {
          view.dirty = true;
          busy = true;
          continue;
        }
        this.render(view);
        view.dirty = false;
        renderedCount++;
      }
    }
    if (busy && typeof window !== 'undefined') {
      this.raf = window.requestAnimationFrame(this.tick);
    }
  };

  private uploadBackdrop(view: GlassView): void {
    const { gl } = this;
    if (!view.back) return;
    if (!view.texture) view.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, view.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, view.back);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    view.backDirty = false;
  }

  render(view: GlassView): void {
    const { gl, glCanvas, uniforms } = this;
    const { canvas, ctx } = view;
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    if (w < 2 || h < 2) return;
    const frame = view.frame();
    if (!frame) {
      ctx.clearRect(0, 0, w, h);
      return;
    }
    if (glCanvas.width !== w || glCanvas.height !== h) {
      glCanvas.width = w;
      glCanvas.height = h;
    }
    if (view.back && (view.backDirty || !view.texture)) this.uploadBackdrop(view);
    const dpr = w / Math.max(1, canvas.clientWidth || w);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, view.back && view.texture ? view.texture : this.blank);
    gl.uniform1i(uniforms.uBack!, 0);
    gl.uniform2f(uniforms.uSize!, w, h);
    gl.uniform1f(uniforms.uDpr!, dpr);
    gl.uniform4f(uniforms.uBox!, frame.cx, frame.cy, frame.hx, frame.hy);
    gl.uniform4f(uniforms.uShape!, frame.radius, frame.bevel, frame.refract, frame.dispersion);
    gl.uniform4f(uniforms.uMat!, frame.frost, frame.tintAlpha, frame.rim, frame.shadow);
    gl.uniform4f(uniforms.uMat2!, frame.shadowSoft, frame.full ? 1 : 0, frame.shadowOffset, 0);
    gl.uniform3f(uniforms.uTint!, frame.tint[0], frame.tint[1], frame.tint[2]);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(glCanvas, 0, 0);
  }
}

let shared: GlassEngine | null | undefined;

/** The shared engine, or null when WebGL2 is unavailable (controls keep their CSS look). */
export function getGlassEngine(): GlassEngine | null {
  if (shared === undefined) shared = GlassEngine.create();
  if (shared && !shared.available) return null;
  return shared ?? null;
}

export function resetGlassEngineForTests(): void {
  shared = undefined;
}
