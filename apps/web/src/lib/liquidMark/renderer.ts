import { MAX_SHAPES, type Shapes, SURFACE_REACH } from "./simulation";

const VERTEX = `#version 300 es
in vec2 corner;
void main() { gl_Position = vec4(corner, 0., 1.); }`;

/**
 * Blends every shape into one distance field with an exponential smooth minimum, so nearby
 * surfaces swell towards each other and join like water.
 */
const FRAGMENT = `#version 300 es
precision highp float;
uniform highp sampler2D shapes;
uniform int count;
uniform vec2 size;
uniform float unitsPerPixel;
uniform float reach;
out vec4 color;

float taperedCapsule(vec2 p, vec2 end, float startRadius, float endRadius) {
  float h = dot(end, end), d = startRadius - endRadius;
  if (h <= d * d + 1e-5) return length(p) - startRadius;
  vec2 q = vec2(dot(p, vec2(end.y, -end.x)), dot(p, end)) / h;
  q.x = abs(q.x);
  vec2 c = vec2(sqrt(h - d * d), d);
  float e = c.x * q.y - c.y * q.x, m = dot(c, q), s = dot(q, q);
  if (e < 0.) return sqrt(h * s) - startRadius;
  if (e > c.x) return sqrt(h * (s + 1. - 2. * q.y)) - endRadius;
  return m - startRadius;
}

float pull(float distance) { return exp(-clamp(distance, -30., 60.) / reach); }

float field(vec2 p) {
  float sum = 0., strand = 1e3, apart = 0.;
  // Nearest strand of each kind: distance, and how loose its end is.
  vec2 odd = vec2(1e3, 0.), even = odd;
  for (int i = 0; i < count; i++) {
    vec4 a = texelFetch(shapes, ivec2(i, 0), 0);
    vec4 b = texelFetch(shapes, ivec2(i, 1), 0);
    float d = taperedCapsule(p - a.xy, b.xy - a.xy, a.z, b.z);
    if (a.w < .5) {
      vec4 surface = texelFetch(shapes, ivec2(i, 2), 0);
      float l = length(p - a.xy) + 1e-4;
      vec2 u = (p - a.xy) / l;
      float falloff = smoothstep(0., 1., l / a.z) * exp(-max(d, 0.) / a.z);
      d -= a.z * falloff * dot(surface.xy, vec2(u.x * u.x - u.y * u.y, 2. * u.x * u.y));
      sum += surface.z * pull(d);
      continue;
    }
    if (a.w >= 2.5) { strand = min(strand, d); continue; }
    apart = fract(a.w) * 2.5;
    if (a.w < 1.5) { if (d < odd.x) odd = vec2(d, b.w); }
    else if (d < even.x) even = vec2(d, b.w);
  }
  if (odd.x < 500.) {
    // Only loose ends flow together, so a joined strand keeps an even width.
    float blend = max(1.7 * min(odd.y, even.y), 1e-3);
    float h = max(blend - abs(odd.x - even.x), 0.) / blend;
    strand = min(strand, min(odd.x, even.x) - h * h * blend * .25);
    sum += apart * pull(max(odd.x, even.x));
  }
  if (strand < 500.) sum += pull(strand);
  return -reach * log(max(sum, 1e-30));
}

void main() {
  vec2 p = (gl_FragCoord.xy - .5 * size) * unitsPerPixel;
  p.y = -p.y;
  float edge = unitsPerPixel * .75;
  color = vec4(0., 0., 0., smoothstep(edge, -edge, field(p)));
}`;

export interface LiquidMarkRenderer {
  /** Paints the shapes onto a square canvas. False once the GPU is lost. */
  paint(
    target: CanvasRenderingContext2D,
    shapes: Shapes,
    unitsAcross: number,
    color: string,
  ): boolean;
}

let shared: LiquidMarkRenderer | null | undefined;

/** One WebGL context draws every mark, because browsers only allow a page a few of them. */
export function liquidMarkRenderer() {
  shared ??= createRenderer();
  return shared;
}

function createRenderer(): LiquidMarkRenderer | null {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
  const program = gl?.createProgram();
  if (!gl || !program) return null;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, "corner");
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.uniform1f(gl.getUniformLocation(program, "reach"), SURFACE_REACH);
  const count = gl.getUniformLocation(program, "count");
  const size = gl.getUniformLocation(program, "size");
  const unitsPerPixel = gl.getUniformLocation(program, "unitsPerPixel");

  return {
    paint(target, shapes, unitsAcross, color) {
      if (gl.isContextLost()) {
        shared = undefined;
        return false;
      }
      const pixels = target.canvas.width;
      if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
      gl.viewport(0, 0, pixels, pixels);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, MAX_SHAPES, 3, 0, gl.RGBA, gl.FLOAT, shapes.data);
      gl.uniform1i(count, shapes.count);
      gl.uniform2f(size, pixels, pixels);
      gl.uniform1f(unitsPerPixel, unitsAcross / pixels);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      target.globalCompositeOperation = "copy";
      target.drawImage(canvas, 0, 0);
      target.globalCompositeOperation = "source-in";
      target.fillStyle = color;
      target.fillRect(0, 0, pixels, pixels);
      return true;
    },
  };
}
