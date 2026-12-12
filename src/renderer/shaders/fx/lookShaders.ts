// All 16 LUT & procedural film look GLSL ES 3.00 fragment shaders ported 1:1 from 0.7.x.

export const LUT_FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D u_input;
uniform sampler3D u_lut;
uniform float u_intensity;
in vec2 v_texCoord;
out vec4 fragColor;
vec3 linearToBt709(vec3 lin) {
  lin = max(lin, vec3(0.0));
  vec3 lo = lin * 4.5;
  vec3 hi = 1.099 * pow(lin, vec3(0.45)) - 0.099;
  return mix(lo, hi, step(0.018, lin));
}
vec3 bt709ToLinear(vec3 encoded) {
  encoded = clamp(encoded, vec3(0.0), vec3(1.0));
  vec3 lo = encoded / 4.5;
  vec3 hi = pow((encoded + 0.099) / 1.099, vec3(1.0 / 0.45));
  return mix(lo, hi, step(0.081, encoded));
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 encoded = linearToBt709(rgb);
  vec3 graded = texture(u_lut, clamp(encoded, vec3(0.0), vec3(1.0))).rgb;
  vec3 outRgb = bt709ToLinear(mix(encoded, graded, u_intensity));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_TEAL_ORANGE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_contrast;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 g = (rgb - 0.5) * u_contrast + 0.5;
  float lum = dot(g, vec3(0.299, 0.587, 0.114));
  vec3 teal = vec3(0.15, 0.45, 0.55);
  vec3 orange = vec3(0.95, 0.55, 0.25);
  vec3 grade = mix(teal * lum * 1.4, orange * (0.4 + lum * 0.9), smoothstep(0.25, 0.75, lum));
  vec3 mixed = mix(g, mix(g * 0.55 + grade * 0.45, grade, 0.35), 1.0);
  vec3 outRgb = mix(rgb, clamp(mixed, 0.0, 1.0), clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_MONO_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_contrast;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  float y = dot(rgb, vec3(0.299, 0.587, 0.114));
  y = clamp((y - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  float n = (grainHash(v_texCoord, u_resolution, u_time, 20.0, 0x11111111u) - 0.5) * u_grain;
  vec3 mono = vec3(clamp(y + n, 0.0, 1.0));
  vec3 outRgb = mix(rgb, mono, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_WARM_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_temperature;
uniform float u_fade;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 w = rgb;
  w.r *= 1.0 + u_temperature * 0.25;
  w.b *= 1.0 - u_temperature * 0.2;
  w = mix(w, vec3(dot(w, vec3(0.3))), u_fade * 0.35);
  w = mix(w, w * vec3(1.05, 0.95, 0.8), 0.35);
  vec3 outRgb = mix(rgb, clamp(w, 0.0, 1.0), clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_COOL_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_temperature;
uniform float u_shadows;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 col = rgb;
  col.b *= 1.0 + u_temperature * 0.22;
  col.r *= 1.0 - u_temperature * 0.12;
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, col * vec3(0.75, 0.9, 1.15), (1.0 - lum) * u_shadows);
  vec3 outRgb = mix(rgb, clamp(col, 0.0, 1.0), clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_SUNSET_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_warmth;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  float g = dot(rgb, vec3(0.299, 0.587, 0.114));
  vec3 warm = rgb * vec3(1.0 + 0.25 * u_warmth, 1.0, 1.0 - 0.15 * u_warmth);
  warm.r = clamp(warm.r + 0.08 * u_warmth, 0.0, 1.5);
  warm.b = clamp(warm.b - 0.05 * u_warmth + g * 0.05, 0.0, 1.0);
  warm = mix(warm, vec3(1.0, 0.78, 0.55), smoothstep(0.55, 1.0, g) * 0.18 * u_warmth);
  vec3 outRgb = mix(rgb, warm, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_CYBER_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_contrast;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 x = (rgb - 0.5) * u_contrast + 0.5;
  float g = dot(x, vec3(0.299, 0.587, 0.114));
  vec3 shadows = mix(x, vec3(0.05, 0.35, 0.55), 0.45);
  vec3 highs = mix(x, vec3(1.0, 0.25, 0.75), 0.35);
  vec3 look = mix(shadows, highs, smoothstep(0.25, 0.75, g));
  look.b = clamp(look.b + 0.08, 0.0, 1.2);
  vec3 outRgb = mix(rgb, look, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_BLEACH_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_fade;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  float g = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 desat = mix(rgb, vec3(g), 0.55);
  desat = mix(desat, desat * desat * (3.0 - 2.0 * desat), 0.25);
  desat = mix(desat, vec3(0.5), u_fade * 0.35);
  desat = clamp(desat * 1.08, 0.0, 1.0);
  vec3 outRgb = mix(rgb, desat, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LOOK_FUJI_CHROME_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_fade;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
vec3 softContrast(vec3 c, float k) {
  vec3 x = clamp(c, 0.0, 1.0);
  return mix(x, x * x * (3.0 - 2.0 * x), k);
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(lum), c, 0.72);
  c = mix(c, max(c, vec3(0.06)), u_fade * 0.45);
  c = softContrast(c, 0.28);
  c.b = clamp(c.b + 0.04 * (1.0 - lum), 0.0, 1.0);
  c.r = clamp(c.r + 0.025 * smoothstep(0.45, 0.95, lum), 0.0, 1.0);
  c.g = clamp(c.g * 0.98, 0.0, 1.0);
  float n = (grainHash(v_texCoord, u_resolution, u_time, 18.0, 0x22222222u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_FUJI_PORTRA_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_warmth;
uniform float u_softness;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(c, (c - 0.5) * 0.88 + 0.5, u_softness);
  c = mix(c, max(c, vec3(0.08 + lum * 0.05)), 0.35);
  c = min(c, vec3(0.96));
  c.r = clamp(c.r * (1.0 + 0.12 * u_warmth), 0.0, 1.2);
  c.g = clamp(c.g * (1.0 + 0.04 * u_warmth) - 0.02, 0.0, 1.1);
  c.b = clamp(c.b * (1.0 - 0.1 * u_warmth) + 0.02, 0.0, 1.0);
  float maxc = max(c.r, max(c.g, c.b));
  float minc = min(c.r, min(c.g, c.b));
  float sat = maxc - minc;
  c = mix(vec3(lum), c, mix(1.0, 0.82, smoothstep(0.15, 0.55, sat)));
  float n = (grainHash(v_texCoord, u_resolution, u_time, 12.0, 0x33333333u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_FUJI_VELVIA_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_saturation;
uniform float u_contrast;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  c = (c - 0.5) * u_contrast + 0.5;
  c.g = clamp(c.g * (1.0 + 0.18 * u_saturation), 0.0, 1.25);
  c.b = clamp(c.b * (1.0 + 0.14 * u_saturation), 0.0, 1.2);
  c.r = clamp(c.r * (1.0 + 0.06 * u_saturation), 0.0, 1.15);
  c = mix(vec3(lum), c, 0.55 + 0.45 * u_saturation);
  c.b = clamp(c.b + 0.03 * (1.0 - lum), 0.0, 1.0);
  float n = (grainHash(v_texCoord, u_resolution, u_time, 16.0, 0x44444444u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_RICOH_GR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_contrast;
uniform float u_cool;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  c = (c - 0.5) * u_contrast + 0.5;
  c.g = clamp(c.g * (1.0 + 0.04 * u_cool), 0.0, 1.1);
  c.b = clamp(c.b * (1.0 + 0.08 * u_cool), 0.0, 1.15);
  c.r = clamp(c.r * (1.0 - 0.05 * u_cool), 0.0, 1.05);
  c = mix(vec3(lum), c, 0.88);
  c = max(c - vec3(0.02), vec3(0.0));
  c *= 1.04;
  float n = (grainHash(v_texCoord, u_resolution, u_time, 22.0, 0x55555555u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_KODAK_GOLD_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_yellow;
uniform float u_fade;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(c, c * c * (3.0 - 2.0 * c), 0.2);
  c = mix(c, max(c, vec3(0.07)), u_fade * 0.5);
  c.r = clamp(c.r * (1.0 + 0.14 * u_yellow), 0.0, 1.2);
  c.g = clamp(c.g * (1.0 + 0.1 * u_yellow) + 0.02, 0.0, 1.15);
  c.b = clamp(c.b * (1.0 - 0.16 * u_yellow), 0.0, 1.0);
  c.g = clamp(c.g + 0.03 * (1.0 - lum) * u_yellow, 0.0, 1.1);
  c = mix(vec3(lum), c, 0.9);
  float n = (grainHash(v_texCoord, u_resolution, u_time, 14.0, 0x66666666u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_DISPOSABLE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_cast;
uniform float u_grain;
uniform float u_vignette;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHashCell(vec2 uv, vec2 res, float t, float rate, uint cellPx, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0))) / cellPx;
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0))) / cellPx;
  uint stepIdx = rate > 0.0 ? uint(max(0.0, floor(t * rate + 1e-4))) : 0u;
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.3, 0.59, 0.11));
  c = mix(c, vec3(0.15 + lum * 0.7), 0.35);
  c = mix(vec3(lum), c, 0.75);
  c.g = clamp(c.g + 0.06 * u_cast, 0.0, 1.1);
  c.r = clamp(c.r + 0.03 * u_cast * smoothstep(0.5, 1.0, lum), 0.0, 1.1);
  c.b = clamp(c.b - 0.04 * u_cast + 0.03 * smoothstep(0.6, 1.0, lum), 0.0, 1.0);
  vec2 uv = v_texCoord * 2.0 - 1.0;
  float v = smoothstep(1.4, 0.35, length(uv));
  c *= mix(1.0, v, u_vignette);
  float n = (grainHashCell(v_texCoord, u_resolution, u_time, 10.0, 1u, 0x77777777u) - 0.5) * u_grain;
  float n2 = (grainHashCell(v_texCoord, u_resolution, 0.0, 0.0, 3u, 0x88888888u) - 0.5) * u_grain * 0.5;
  c = clamp(c + n + n2, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LOOK_CINESTILL_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_cyan;
uniform float u_contrast;
uniform float u_grain;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint wangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float grainHash(vec2 uv, vec2 res, float t, float rate, uint salt) {
  uint px = uint(clamp(floor(uv.x * res.x), 0.0, max(res.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - uv.y) * res.y), 0.0, max(res.y - 1.0, 0.0)));
  uint stepIdx = uint(max(0.0, floor(t * rate + 1e-4)));
  uint h = wangHash(px ^ (py * 0x9e3779b1u) ^ (stepIdx * 0x85ebca6bu) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  vec4 src = texture(u_input, v_texCoord);
  if (src.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = src.rgb / src.a;
  vec3 c = rgb;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = (c - 0.5) * u_contrast + 0.5;
  c.b = clamp(c.b + 0.1 * u_cyan * (1.0 - lum), 0.0, 1.2);
  c.g = clamp(c.g + 0.04 * u_cyan, 0.0, 1.15);
  c.r = clamp(c.r - 0.05 * u_cyan * (1.0 - lum) + 0.06 * smoothstep(0.55, 1.0, lum), 0.0, 1.15);
  float hi = smoothstep(0.65, 0.95, lum);
  c = mix(c, min(c * vec3(0.9, 1.05, 1.12) + 0.08, vec3(1.0)), hi * 0.45 * u_cyan);
  float n = (grainHash(v_texCoord, u_resolution, u_time, 20.0, 0x99999999u) - 0.5) * u_grain;
  c = clamp(c + n, 0.0, 1.0);
  vec3 outRgb = mix(rgb, c, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * src.a, src.a);
}`;

export const LUT_FRAG_MAP: Record<string, string> = {
  'builtin:slog3-s709': LUT_FRAG,
  'builtin:canon-log3-709': LUT_FRAG,
  'builtin:look-teal-orange': LOOK_TEAL_ORANGE_FRAG,
  'builtin:look-mono': LOOK_MONO_FRAG,
  'builtin:look-warm': LOOK_WARM_FRAG,
  'builtin:look-cool': LOOK_COOL_FRAG,
  'builtin:look-sunset': LOOK_SUNSET_FRAG,
  'builtin:look-cyber': LOOK_CYBER_FRAG,
  'builtin:look-bleach': LOOK_BLEACH_FRAG,
  'builtin:look-fuji-chrome': LOOK_FUJI_CHROME_FRAG,
  'builtin:look-fuji-portra': LOOK_FUJI_PORTRA_FRAG,
  'builtin:look-fuji-velvia': LOOK_FUJI_VELVIA_FRAG,
  'builtin:look-ricoh-gr': LOOK_RICOH_GR_FRAG,
  'builtin:look-kodak-gold': LOOK_KODAK_GOLD_FRAG,
  'builtin:look-disposable': LOOK_DISPOSABLE_FRAG,
  'builtin:look-cinestill': LOOK_CINESTILL_FRAG,
};
