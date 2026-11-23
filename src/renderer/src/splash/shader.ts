/**
 * Roar's animated logo: the Roar symbol rendered as drifting smoke in WebGL2. The startup splash
 * shows it, and the first-launch onboarding opens on it.
 *
 * Ported from the logo shader exported with konverthq.com/tools/shader (the "smoke" material,
 * preset 7, with the parameters below). Only that material and the helpers it uses are kept;
 * the GLSL is otherwise unchanged. The silhouette is uploaded as a mask, plus a blurred copy of
 * it whose gradient gives the mark its bevelled edges.
 */

/** The tone of the still symbol shown where the shader cannot run: the smoke material's mid colour. */
export const SMOKE_FALLBACK_TONE = '#ccd2d9'

/** The reference's settings for the smoke material. */
const SMOKE = {
  speed: 1,
  zoom: 0.985,
  intensity: 0.6,
  colA: [100 / 255, 100 / 255, 100 / 255],
  colB: [204 / 255, 210 / 255, 217 / 255],
  colC: [1, 1, 1],
  angle: 0,
  p1: 0.55,
  p2: 0.5,
  p3: 0.5
} as const

const VERTEX = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform vec4 u_bg;
uniform float u_aspect;
uniform float u_time;
uniform float u_zoom;
uniform float u_intensity;
uniform vec3 u_colA;
uniform vec3 u_colB;
uniform vec3 u_colC;
uniform float u_angle;
uniform vec2 u_mouse;
uniform float u_mouseStrength;
uniform float u_energy;
uniform float u_p1;
uniform float u_p2;
uniform float u_p3;
uniform sampler2D u_mask;
uniform sampler2D u_maskBlur;
uniform vec2 u_maskRes;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float sn2(vec2 p) {
  return vnoise(p) * 0.62 + vnoise(p * 2.15 + 5.2) * 0.38;
}

mat2 rot(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float blurMask(vec2 uv) {
  return texture(u_maskBlur, uv).a;
}

void emboss(vec2 uv, out vec2 n, out float edgeness) {
  vec2 texel = 1.0 / u_maskRes;
  float o = 8.0;
  float lft = blurMask(uv - vec2(texel.x * o, 0.0));
  float rgt = blurMask(uv + vec2(texel.x * o, 0.0));
  float upv = blurMask(uv + vec2(0.0, texel.y * o));
  float dwn = blurMask(uv - vec2(0.0, texel.y * o));
  float g = 1.0 / (2.0 * o);
  n = vec2((rgt - lft) * g, (upv - dwn) * g);
  edgeness = 1.0 - min(min(lft, rgt), min(upv, dwn));
}

vec3 matSmoke(vec2 uv, vec2 p, vec2 m, float mf, float t) {
  vec2 en; float edgeness;
  emboss(uv, en, edgeness);
  vec2 rp = rot(u_angle) * p;
  vec2 q = rp * 2.8 * u_zoom + vec2(t * 0.10, 0.0);
  q += en * 5.0;
  vec2 d0 = p - m;
  q += vec2(-d0.y, d0.x) * mf * (0.30 + 0.40 * u_energy);
  vec2 w1 = vec2(sn2(q + vec2(0.0, t * 0.04)),
                 sn2(q + vec2(4.7, 9.2) - t * 0.05));
  vec2 w2 = vec2(sn2(q + 2.2 * w1 + vec2(1.7, 9.2)),
                 sn2(q + 2.2 * w1 + vec2(8.3, 2.8)));
  float turb = 1.2 + 1.6 * u_p3;
  float d = sn2(q + turb * w2);
  float body = smoothstep(0.44 - 0.26 * u_p1, 0.85 - 0.20 * u_p1, d);
  vec3 col = mix(u_colA, u_colC, body);
  float wisp = pow(smoothstep(0.48, 0.80, d), 1.6);
  col = mix(col, u_colB, wisp * (0.30 + 0.65 * u_p2));
  col *= 0.70 + 0.65 * w2.x;
  col += u_colB * edgeness * edgeness * (0.2 + 0.35 * u_intensity);
  col *= 1.0 + mf * 0.25 * (1.0 + u_energy);
  col *= mix(0.8, 1.35, u_intensity);
  return col;
}

vec3 shade(vec2 uv, float t) {
  vec2 p = (uv - 0.5) * vec2(u_aspect, 1.0);
  vec2 m = u_mouse;
  float rr = 0.36 * max(u_aspect, 1.0);
  float md2 = dot(p - m, p - m);
  float mf = exp(-md2 / (rr * rr * 0.35)) * u_mouseStrength;
  return max(matSmoke(uv, p, m, mf, t), 0.0);
}

void main() {
  float m = textureLod(u_mask, v_uv, 0.0).a;
  vec3 mat = m > 0.001 ? shade(v_uv, u_time) : vec3(0.0);
  float alpha = m + u_bg.a * (1.0 - m);
  vec3 rgb = mat * m + u_bg.rgb * u_bg.a * (1.0 - m);
  outColor = vec4(rgb, alpha);
}
`

const UNIFORMS = [
  'u_bg', 'u_aspect', 'u_time', 'u_zoom', 'u_intensity', 'u_colA', 'u_colB', 'u_colC', 'u_angle',
  'u_mouse', 'u_mouseStrength', 'u_energy', 'u_p1', 'u_p2', 'u_p3', 'u_mask', 'u_maskBlur', 'u_maskRes'
] as const
type Uniform = (typeof UNIFORMS)[number]

export interface LogoShaderOptions {
  /** The decoded symbol artwork; its intrinsic size sets its proportions. */
  logo: HTMLImageElement
  /**
   * The backdrop colour as `#rrggbb`, or null to leave the canvas transparent around the mark so
   * the page behind it shows through (the mark's edges then blend with whatever is there).
   */
  background: string | null
  /** The share of the canvas's shorter side the symbol occupies, centred. */
  markScale: number
  /** Draws one still frame instead of animating, and ignores the pointer. */
  still: boolean
  /** Called once the first frame is on the canvas. */
  onFirstFrame: () => void
  /** Called when WebGL is lost after starting; the caller shows the fallback. */
  onContextLost: () => void
}

export interface LogoShader {
  dispose(): void
}

export class ShaderUnavailableError extends Error {}

function hexToRgb(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) throw new Error(`Expected a #rrggbb colour, got ${hex}`)
  return [parseInt(match[1]!, 16) / 255, parseInt(match[2]!, 16) / 255, parseInt(match[3]!, 16) / 255]
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new ShaderUnavailableError('Could not create a shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'unknown error'
    gl.deleteShader(shader)
    throw new ShaderUnavailableError(`Shader did not compile: ${info}`)
  }
  return shader
}

function texture(gl: WebGL2RenderingContext, unit: number): WebGLTexture {
  const created = gl.createTexture()
  if (!created) throw new ShaderUnavailableError('Could not create a texture')
  gl.activeTexture(unit)
  gl.bindTexture(gl.TEXTURE_2D, created)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return created
}

/**
 * Starts the shader on `canvas`, which it keeps sized to its CSS box. Throws
 * `ShaderUnavailableError` when WebGL2 or the program is unavailable.
 */
export function startLogoShader(canvas: HTMLCanvasElement, options: LogoShaderOptions): LogoShader {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false })
  if (!gl) throw new ShaderUnavailableError('WebGL2 is not available')

  const program = gl.createProgram()
  if (!program) throw new ShaderUnavailableError('Could not create a shader program')
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX))
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new ShaderUnavailableError(`Shader program did not link: ${gl.getProgramInfoLog(program) ?? 'unknown error'}`)
  }
  gl.useProgram(program)

  // One triangle that covers the viewport.
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

  const location = {} as Record<Uniform, WebGLUniformLocation | null>
  for (const name of UNIFORMS) location[name] = gl.getUniformLocation(program, name)

  // Settings that never change are set once.
  // The fragment shader blends by the backdrop's alpha; zero makes it emit only the mark,
  // premultiplied, as the context expects.
  gl.uniform4fv(location.u_bg, options.background === null ? [0, 0, 0, 0] : [...hexToRgb(options.background), 1])
  gl.uniform1f(location.u_zoom, SMOKE.zoom)
  gl.uniform1f(location.u_intensity, SMOKE.intensity)
  gl.uniform3fv(location.u_colA, SMOKE.colA)
  gl.uniform3fv(location.u_colB, SMOKE.colB)
  gl.uniform3fv(location.u_colC, SMOKE.colC)
  gl.uniform1f(location.u_angle, SMOKE.angle)
  gl.uniform1f(location.u_p1, SMOKE.p1)
  gl.uniform1f(location.u_p2, SMOKE.p2)
  gl.uniform1f(location.u_p3, SMOKE.p3)
  gl.uniform1i(location.u_mask, 0)
  gl.uniform1i(location.u_maskBlur, 1)

  const maskTexture = texture(gl, gl.TEXTURE0)
  const blurTexture = texture(gl, gl.TEXTURE1)
  const maskCanvas = document.createElement('canvas')
  const blurCanvas = document.createElement('canvas')
  const { logo } = options

  /** Draws the symbol centred at `markScale` of the shorter side, then its blurred copy. */
  function uploadMask(): void {
    const width = canvas.width
    const height = canvas.height
    maskCanvas.width = width
    maskCanvas.height = height
    const context = maskCanvas.getContext('2d')
    const blurContext = blurCanvas.getContext('2d')
    if (!context || !blurContext) throw new ShaderUnavailableError('2D canvas is not available')
    const box = Math.min(width, height) * options.markScale
    const scale = Math.min(box / logo.naturalWidth, box / logo.naturalHeight)
    const drawWidth = logo.naturalWidth * scale
    const drawHeight = logo.naturalHeight * scale
    context.clearRect(0, 0, width, height)
    context.drawImage(logo, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight)

    gl!.activeTexture(gl!.TEXTURE0)
    gl!.bindTexture(gl!.TEXTURE_2D, maskTexture)
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, true)
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA, gl!.RGBA, gl!.UNSIGNED_BYTE, maskCanvas)
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, false)

    blurCanvas.width = width
    blurCanvas.height = height
    blurContext.clearRect(0, 0, width, height)
    blurContext.filter = `blur(${Math.min(16, Math.max(6, Math.round(Math.min(width, height) * 0.007)))}px)`
    blurContext.drawImage(maskCanvas, 0, 0)
    blurContext.filter = 'none'
    gl!.activeTexture(gl!.TEXTURE1)
    gl!.bindTexture(gl!.TEXTURE_2D, blurTexture)
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, true)
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA, gl!.RGBA, gl!.UNSIGNED_BYTE, blurCanvas)
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, false)
  }

  /** Matches the drawing buffer to the canvas's CSS size; returns whether it changed. */
  function resize(): boolean {
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const rect = canvas.getBoundingClientRect()
    const width = Math.max(1, Math.round(rect.width * ratio))
    const height = Math.max(1, Math.round(rect.height * ratio))
    if (canvas.width === width && canvas.height === height) return false
    canvas.width = width
    canvas.height = height
    gl!.viewport(0, 0, width, height)
    uploadMask()
    return true
  }

  // Pointer interaction, as in the reference: a smoothed cursor position, its presence, and the
  // energy of its movement swirl the smoke near it.
  const mouse = [0, 0]
  const mouseTarget = [0, 0]
  let strength = 0
  let hover = 0
  let pointerX = 0
  let pointerY = 0
  let lastX = 0
  let lastY = 0
  let energy = 0
  const onPointerMove = (event: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect()
    const aspect = rect.width / Math.max(1, rect.height)
    mouseTarget[0] = ((event.clientX - rect.left) / rect.width - 0.5) * aspect
    mouseTarget[1] = -((event.clientY - rect.top) / rect.height - 0.5)
    if (hover === 0) {
      lastX = event.clientX
      lastY = event.clientY
    }
    pointerX = event.clientX
    pointerY = event.clientY
    hover = 1
  }
  const onPointerLeave = (): void => {
    hover = 0
  }

  let phase = 0
  let last = performance.now()
  let frameId = 0
  let firstFrame = true
  let disposed = false

  function draw(): void {
    gl!.uniform1f(location.u_aspect, canvas.width / Math.max(1, canvas.height))
    gl!.uniform1f(location.u_time, phase)
    gl!.uniform2fv(location.u_mouse, mouse)
    gl!.uniform1f(location.u_mouseStrength, strength)
    gl!.uniform1f(location.u_energy, energy)
    gl!.uniform2f(location.u_maskRes, canvas.width, canvas.height)
    gl!.drawArrays(gl!.TRIANGLES, 0, 3)
    if (firstFrame) {
      firstFrame = false
      options.onFirstFrame()
    }
  }

  function frame(now: number): void {
    if (disposed) return
    frameId = requestAnimationFrame(frame)
    const dt = Math.min(0.1, (now - last) / 1000)
    last = now
    phase += dt * SMOKE.speed
    const smooth = 1 - Math.exp(-dt / 0.05)
    mouse[0] = mouse[0]! + (mouseTarget[0]! - mouse[0]!) * smooth
    mouse[1] = mouse[1]! + (mouseTarget[1]! - mouse[1]!) * smooth
    strength += (hover - strength) * (1 - Math.exp(-dt / 0.12))
    const speed = Math.hypot(pointerX - lastX, pointerY - lastY) / Math.max(dt, 1e-4)
    lastX = pointerX
    lastY = pointerY
    energy = Math.max(energy * Math.exp(-dt / 0.5), Math.min(speed / 2200, 1.35))
    draw()
  }

  // A still frame is redrawn when the size changes; the animation redraws every frame anyway.
  const observer = new ResizeObserver(() => {
    if (resize() && options.still && !firstFrame) draw()
  })

  const onContextLost = (event: Event): void => {
    event.preventDefault()
    dispose()
    options.onContextLost()
  }
  canvas.addEventListener('webglcontextlost', onContextLost)

  resize()
  observer.observe(canvas)
  if (options.still) {
    draw()
  } else {
    window.addEventListener('pointermove', onPointerMove)
    document.documentElement.addEventListener('pointerleave', onPointerLeave)
    frameId = requestAnimationFrame(frame)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    cancelAnimationFrame(frameId)
    observer.disconnect()
    window.removeEventListener('pointermove', onPointerMove)
    document.documentElement.removeEventListener('pointerleave', onPointerLeave)
    canvas.removeEventListener('webglcontextlost', onContextLost)
  }

  return { dispose }
}
