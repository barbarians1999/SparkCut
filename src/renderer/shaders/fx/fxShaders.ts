// All 37 builtin:fx-* GLSL ES 3.00 fragment shaders ported 1:1 from 0.7.x src/gl/fx/*.frag.

export const GAUSSIAN_COPY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
in vec2 v_texCoord;
out vec4 fragColor;
void main() { fragColor = texture(u_input, v_texCoord); }`;

export const GAUSSIAN_REGION_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform sampler2D u_blurred;
uniform float u_width;
uniform float u_height;
uniform float u_center_x;
uniform float u_center_y;
uniform float u_width_ratio;
uniform float u_height_ratio;
uniform float u_feather;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 res = vec2(u_width, u_height);
  vec2 center = vec2(u_center_x, 1.0 - u_center_y) * res;
  vec2 halfSize = vec2(u_width_ratio, u_height_ratio) * res * 0.5;
  vec2 d = abs(v_texCoord * res - center) - halfSize;
  float dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  float mask = u_feather > 0.0 ? 1.0 - smoothstep(-u_feather, 0.0, dist) : float(dist <= 0.0);
  fragColor = mix(texture(u_input, v_texCoord), texture(u_blurred, v_texCoord), mask);
}`;

export function gaussianKernel(strength: number, scale = 1) {
  const safe = Number.isFinite(strength) ? Math.max(1, Math.min(100, strength)) : 70;
  const safeScale = Number.isFinite(scale) && scale > 0 && scale < 1 ? scale : 1;
  const rawSigma = Math.max(1, Math.round(safe * 0.24));
  const sigma = safeScale < 1 ? Math.max(1, rawSigma * safeScale) : rawSigma;
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const weights = Array.from({ length: radius + 1 }, (_, index) =>
    Math.exp(-(index ** 2) / (2 * sigma ** 2)),
  );
  const total = weights[0]! + 2 * weights.slice(1).reduce((sum, value) => sum + value, 0);
  const normalized = weights.map((value) => value / total);
  const pairs: Array<{ offset: number; weight: number }> = [];
  for (let index = 1; index <= radius; index += 2) {
    const first = normalized[index]!;
    const second = normalized[index + 1] ?? 0;
    const weight = first + second;
    pairs.push({ weight, offset: index + second / weight });
  }
  return { sigma, radius, weights: normalized, center: normalized[0]!, pairs };
}

export function gaussianFragment(strength: number, scale = 1): string {
  const kernel = gaussianKernel(strength, scale);
  const num = (value: number) => value.toFixed(10);
  return `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_direction;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 stepUV = u_direction / u_resolution;
  vec4 sum = texture(u_input, v_texCoord) * ${num(kernel.center)};
  ${kernel.pairs
    .map(
      (pair) =>
        `sum += (texture(u_input, v_texCoord + stepUV * ${num(pair.offset)}) + texture(u_input, v_texCoord - stepUV * ${num(pair.offset)})) * ${num(pair.weight)};`,
    )
    .join('\n  ')}
  fragColor = sum;
}`;
}

export const LUMA_KEY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_threshold;
uniform float u_softness;
uniform float u_gamma;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 color = texture(u_input, v_texCoord);
  if (color.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = color.rgb / color.a;
  float maxChan = max(rgb.r, max(rgb.g, rgb.b));
  float baseAlpha = smoothstep(u_threshold, u_threshold + u_softness, maxChan);
  float alpha = pow(baseAlpha, u_gamma) * color.a;
  float edgeMask = 1.0 - smoothstep(0.0, 0.6, alpha);
  vec3 correctedRgb = mix(rgb, rgb / max(maxChan, 0.15) * 0.5, edgeMask);
  vec3 finalRgb = 1.0 - (1.0 - correctedRgb) * (1.0 - correctedRgb * 0.2 * u_intensity);
  fragColor = vec4(clamp(finalRgb, 0.0, 1.0) * alpha, alpha);
}`;

export const LOCAL_MOSAIC_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_width;
uniform float u_height;
uniform float u_center_x;
uniform float u_center_y;
uniform float u_width_ratio;
uniform float u_height_ratio;
uniform float u_block_size;
uniform float u_feather;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 res = vec2(u_width, u_height);
  vec2 px = v_texCoord * res;
  vec2 center = vec2(u_center_x, u_center_y) * res;
  vec2 halfSize = vec2(u_width_ratio * res.x, u_height_ratio * res.y) * 0.5;
  float safe_block_size = max(u_block_size, 1.0);
  vec2 blockUV = (floor(px / safe_block_size) + 0.5) * safe_block_size / res;
  blockUV = clamp(blockUV, 0.0, 1.0);
  vec4 pixelated = texture(u_input, blockUV);
  vec4 original  = texture(u_input, v_texCoord);
  vec2 d = abs(px - center) - halfSize;
  float dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  float mask = 1.0 - smoothstep(-max(u_feather, 0.01), 0.0, dist);
  fragColor = mix(original, pixelated, mask);
}`;

export const MAGNIFY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_width;
uniform float u_height;
uniform float u_center_x;
uniform float u_center_y;
uniform float u_radius;
uniform float u_magnification;
uniform float u_border_width;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 res    = vec2(u_width, u_height);
  vec2 px     = v_texCoord * res;
  vec2 center = vec2(u_center_x, u_center_y) * res;
  float r     = u_radius * min(res.x, res.y) * 0.5;
  float bw    = u_border_width;
  float dist  = length(px - center);
  vec2 magUV  = clamp((center + (px - center) / u_magnification) / res, 0.0, 1.0);
  vec4 orig   = texture(u_input, v_texCoord);
  vec4 mag    = texture(u_input, magUV);
  float inner  = 1.0 - smoothstep(r - 1.5, r + 1.5, dist);
  float outer  = 1.0 - smoothstep((r + bw) - 1.5, (r + bw) + 1.5, dist);
  float border = clamp(outer - inner, 0.0, 1.0);
  vec4 col = orig;
  col = mix(col, vec4(1.0, 1.0, 1.0, 1.0), border);
  col = mix(col, mag, inner);
  fragColor = col;
}`;

export const RECT_MASK_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_canvas_width;
uniform float u_canvas_height;
uniform float u_center_x;
uniform float u_center_y;
uniform float u_rect_width;
uniform float u_rect_height;
uniform float u_corner_radius;
uniform float u_feather;
uniform float u_invert;
in vec2 v_texCoord;
out vec4 fragColor;
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec2 res = vec2(u_canvas_width, u_canvas_height);
  vec2 pixelPos = v_texCoord * res;
  vec2 center = vec2(u_center_x, u_center_y) * res;
  vec2 b = vec2(u_rect_width * u_canvas_width, u_rect_height * u_canvas_height) * 0.5;
  float r = min(u_corner_radius, min(b.x, b.y));
  float dist = sdRoundedBox(pixelPos - center, b, r);
  float f = max(u_feather, 0.001);
  float mask = smoothstep(f * 0.5, -f * 0.5, dist);
  if (u_invert > 0.5) {
    mask = 1.0 - mask;
  }
  fragColor = vec4(color.rgb * mask, color.a * mask);
}`;

export const CIRCLE_MASK_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_width;
uniform float u_height;
uniform float u_center_x;
uniform float u_center_y;
uniform float u_radius;
uniform float u_feather;
uniform float u_invert;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 color = texture(u_input, v_texCoord);
  vec2 res = vec2(u_width, u_height);
  vec2 pixelPos = v_texCoord * res;
  vec2 center = vec2(u_center_x, u_center_y) * res;
  float r = u_radius * min(res.x, res.y) * 0.5;
  float dist = length(pixelPos - center) - r;
  float f = max(u_feather, 0.001);
  float mask = smoothstep(f * 0.5, -f * 0.5, dist);
  if (u_invert > 0.5) {
    mask = 1.0 - mask;
  }
  fragColor = vec4(color.rgb * mask, color.a * mask);
}`;

export const CRT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_scanlineIntensity;
uniform float u_curvature;
uniform float u_noiseAmount;
uniform float u_rgbShift;
uniform float u_brightness;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
vec2 distort(vec2 uv) {
  uv -= 0.5;
  float d = dot(uv, uv);
  uv *= 1.0 + u_curvature * d;
  uv += 0.5;
  return uv;
}
float rand(vec2 co) {
  return fract(sin(dot(co.xy ,vec2(12.9898,78.233))) * 43758.5453);
}
void main() {
  vec2 uv = distort(v_texCoord);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }
  float wobble = sin(uv.y * 50.0 + u_time * 5.0) * 0.001;
  vec2 uvShift = vec2(wobble, 0.0);
  float r = texture(u_input, uv + uvShift + vec2(u_rgbShift, 0.0)).r;
  float g = texture(u_input, uv + uvShift).g;
  float b = texture(u_input, uv + uvShift - vec2(u_rgbShift, 0.0)).b;
  float srcAlpha = texture(u_input, uv + uvShift).a;
  vec3 col = vec3(r, g, b) * u_brightness;
  float scan = sin(uv.y * 800.0) * 0.5 + 0.5;
  col -= scan * u_scanlineIntensity;
  float noise = (rand(uv + fract(u_time)) - 0.5) * u_noiseAmount;
  col += noise;
  float vignette = 1.0 - length(v_texCoord - 0.5) * 1.2;
  float vignFactor = smoothstep(0.0, 0.2, vignette);
  col *= vignFactor;
  fragColor = vec4(clamp(col, 0.0, srcAlpha * vignFactor), srcAlpha * vignFactor);
}`;

export const ASCII_RAIN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_gridSize;
uniform vec3 u_color;
in vec2 v_texCoord;
out vec4 fragColor;

const int chars[16] = int[16](
  9367, 9389, 5101, 18575, 29874, 18855, 23530, 29847,
  31143, 23407, 29647, 27502, 31599, 29679, 27566, 31727
);

uint asciiWangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}

float asciiHashCell(uvec2 cell) {
  uint h = asciiWangHash(cell.x ^ (cell.y * 0x9e3779b1u) ^ 0x4b1d5a39u);
  return float(h & 0x00ffffffu) / 16777216.0;
}

void main() {
  vec2 uvPx = v_texCoord * u_resolution;
  vec2 cellSizePx = vec2(max(4.0, u_gridSize));
  vec2 cellId = floor(uvPx / cellSizePx);
  vec2 cellUv = fract(uvPx / cellSizePx);
  vec2 cellCenterUv = (cellId + 0.5) * cellSizePx / u_resolution;
  vec3 vidColor = texture(u_input, cellCenterUv).rgb;
  float lum = dot(vidColor, vec3(0.299, 0.587, 0.114));
  uvec2 cid = uvec2(max(cellId, vec2(0.0)));
  float rnd = asciiHashCell(cid);
  if (lum < 0.05 + rnd * 0.08) {
    fragColor = vec4(0.0);
    return;
  }
  float mappedLum = clamp((lum + rnd * 0.3 - 0.15), 0.0, 1.0);
  int charIdx = clamp(int(mappedLum * 15.99), 0, 15);
  vec2 localUv = cellUv * vec2(5.0, 7.0) - vec2(1.0, 1.0);
  vec2 gridPos = floor(localUv);
  vec2 gridFract = fract(localUv);
  float charAlpha = 0.0;
  int cx = int(gridPos.x);
  int cy = int(gridPos.y);
  if (cx >= 0 && cx < 3 && cy >= 0 && cy < 5) {
    int bitIdx = cy * 3 + cx;
    int charData = chars[charIdx];
    float bitOn = float((charData >> bitIdx) & 1);
    float box = smoothstep(0.65, 0.2, max(abs(gridFract.x - 0.5), abs(gridFract.y - 0.5)));
    charAlpha = bitOn * box;
  }
  float distToCenter = length(cellUv - 0.5);
  float cellGlow = smoothstep(0.8, 0.0, distToCenter) * lum * 0.4;
  float intensity = clamp(charAlpha + cellGlow, 0.0, 1.0);
  vec3 finalColor = u_color * intensity * (0.6 + lum * 1.2);
  fragColor = vec4(clamp(finalColor, 0.0, 1.0), intensity);
}`;

export const ASCII_RAIN_BLUR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_direction;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 texel = 1.0 / u_resolution;
  vec4 sum = vec4(0.0);
  sum += texture(u_input, v_texCoord - 4.0 * texel * u_direction) * 0.016216;
  sum += texture(u_input, v_texCoord - 3.0 * texel * u_direction) * 0.054054;
  sum += texture(u_input, v_texCoord - 2.0 * texel * u_direction) * 0.1216216;
  sum += texture(u_input, v_texCoord - 1.0 * texel * u_direction) * 0.1945946;
  sum += texture(u_input, v_texCoord) * 0.227027;
  sum += texture(u_input, v_texCoord + 1.0 * texel * u_direction) * 0.1945946;
  sum += texture(u_input, v_texCoord + 2.0 * texel * u_direction) * 0.1216216;
  sum += texture(u_input, v_texCoord + 3.0 * texel * u_direction) * 0.054054;
  sum += texture(u_input, v_texCoord + 4.0 * texel * u_direction) * 0.016216;
  fragColor = sum;
}`;

export const ASCII_RAIN_COMPOSITE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform sampler2D u_bloom;
uniform float u_glow;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 base = texture(u_input, v_texCoord);
  vec4 bloom = texture(u_bloom, v_texCoord);
  vec3 color = base.rgb + bloom.rgb * u_glow;
  float alpha = clamp(base.a + bloom.a * u_glow, 0.0, 1.0);
  fragColor = vec4(clamp(color, 0.0, 1.0), alpha);
}`;

export const CAMERA_SHAKE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_time;
uniform float u_strength;
uniform float u_speed;
uniform float u_zoom;
uniform float u_rotation;
uniform float u_breathe;
in vec2 v_texCoord;
out vec4 fragColor;
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p *= 2.0;
    a *= 0.5;
  }
  return v;
}
void main() {
  float t = u_time * u_speed;
  vec2 pos = v_texCoord - 0.5;
  float shakeX = (fbm(vec2(t, 0.0)) - 0.5) * u_strength * 0.05;
  float shakeY = (fbm(vec2(0.0, t)) - 0.5) * u_strength * 0.05;
  float angle = (fbm(vec2(t * 0.5, t * 0.5)) - 0.5) * u_rotation * 0.1;
  float breath = 1.0 + (sin(t * 0.5) * 0.02 * u_breathe);
  float zoom = u_zoom * breath;
  float cs = cos(angle);
  float sn = sin(angle);
  vec2 uv = vec2(pos.x * cs - pos.y * sn, pos.x * sn + pos.y * cs) / zoom + 0.5 + vec2(shakeX, shakeY);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.0);
  } else {
    fragColor = texture(u_input, uv);
  }
}`;

export const TILT_SHIFT_PASS1_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_focusY;
uniform float u_focusWidth;
uniform float u_tiltAngle;
uniform float u_blurStrength;
uniform float u_blurSide;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float aspect = u_resolution.x / u_resolution.y;
  float dx = (v_texCoord.x - 0.5) * aspect;
  float dy = v_texCoord.y - u_focusY;
  float signed_dist = dy * cos(u_tiltAngle) - dx * sin(u_tiltAngle);
  float active_dist = abs(signed_dist);
  if (u_blurSide == 1.0) active_dist = max(0.0, signed_dist);
  else if (u_blurSide == 2.0) active_dist = max(0.0, -signed_dist);
  float maxBlur = u_blurStrength * 4.0;
  float blurAmt = min(maxBlur, max(0.0, active_dist - u_focusWidth * 0.5) * u_blurStrength * 4.0) * 0.7071;
  if (blurAmt < 0.5) { fragColor = texture(u_input, v_texCoord); return; }
  float goldenAngle = 2.39996323;
  vec4 color = vec4(0.0); float tot = 0.0;
  for(int i = 0; i < 16; i++) {
    float r = sqrt(float(i) + 0.5) / 4.0;
    float theta = float(i) * goldenAngle;
    vec2 offset = vec2(cos(theta), sin(theta)) * r * blurAmt / u_resolution;
    float weight = exp(-r * r * 2.0);
    color += texture(u_input, v_texCoord + offset) * weight;
    tot += weight;
  }
  fragColor = color / tot;
}`;

export const TILT_SHIFT_PASS2_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_focusY;
uniform float u_focusWidth;
uniform float u_tiltAngle;
uniform float u_blurStrength;
uniform float u_blurSide;
uniform float u_saturation;
uniform float u_vignette;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float aspect = u_resolution.x / u_resolution.y;
  float dx = (v_texCoord.x - 0.5) * aspect;
  float dy = v_texCoord.y - u_focusY;
  float signed_dist = dy * cos(u_tiltAngle) - dx * sin(u_tiltAngle);
  float active_dist = abs(signed_dist);
  if (u_blurSide == 1.0) active_dist = max(0.0, signed_dist);
  else if (u_blurSide == 2.0) active_dist = max(0.0, -signed_dist);
  float maxBlur = u_blurStrength * 4.0;
  float blurAmt = min(maxBlur, max(0.0, active_dist - u_focusWidth * 0.5) * u_blurStrength * 4.0) * 0.7071;
  vec4 color = vec4(0.0);
  if (blurAmt < 0.5) {
    color = texture(u_input, v_texCoord);
  } else {
    float goldenAngle = 2.39996323; float tot = 0.0;
    for(int i = 0; i < 16; i++) {
      float r = sqrt(float(i) + 0.5) / 4.0;
      float theta = float(i) * goldenAngle + 1.570796;
      vec2 offset = vec2(cos(theta), sin(theta)) * r * blurAmt / u_resolution;
      float weight = exp(-r * r * 2.0);
      color += texture(u_input, v_texCoord + offset) * weight;
      tot += weight;
    }
    color /= tot;
  }
  if (color.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = color.rgb / color.a;
  float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(lum), rgb, u_saturation);
  float v_rf = length(v_texCoord - 0.5);
  float vignAmt = u_vignette * smoothstep(0.2, 0.8, v_rf);
  float vignFactor = mix(1.0, 0.1, vignAmt);
  float outAlpha = clamp(color.a * vignFactor, 0.0, 1.0);
  fragColor = vec4(clamp(rgb * vignFactor, 0.0, 1.0) * outAlpha, outAlpha);
}`;

export const CHROMA_KEY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec3 u_keyColor;
uniform float u_similarity;
uniform float u_smoothness;
uniform float u_spill;
in vec2 v_texCoord;
out vec4 fragColor;
vec2 chroma(vec3 rgb) {
  float cb = -0.168736 * rgb.r - 0.331264 * rgb.g + 0.5 * rgb.b;
  float cr = 0.5 * rgb.r - 0.418688 * rgb.g - 0.081312 * rgb.b;
  return vec2(cb, cr);
}
void main() {
  vec4 color = texture(u_input, v_texCoord);
  if (color.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = color.rgb / color.a;
  vec2 pixelCbCr = chroma(rgb);
  vec2 keyCbCr = chroma(u_keyColor);
  float dist = distance(pixelCbCr, keyCbCr);
  float alpha = smoothstep(u_similarity, u_similarity + u_smoothness, dist) * color.a;
  float spillAmount = (1.0 - smoothstep(u_similarity, u_similarity + u_smoothness * 3.0, dist)) * u_spill;
  float gray = dot(rgb, vec3(0.299, 0.587, 0.114));
  vec3 despilled = mix(rgb, vec3(gray), spillAmount);
  fragColor = vec4(clamp(despilled, 0.0, 1.0) * alpha, alpha);
}`;

export const COLOR_WHEELS_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec3 u_liftColor;
uniform vec3 u_gammaColor;
uniform vec3 u_gainColor;
uniform float u_intensity;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 lift = (u_liftColor - 0.5) * 0.5;
  vec3 gain = 0.25 + u_gainColor * 1.5;
  vec3 gamma = exp2((0.5 - u_gammaColor) * 2.0);
  vec3 graded = pow(clamp(rgb * gain + lift, 0.0, 1.0), gamma);
  vec3 outRgb = mix(rgb, graded, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const LEVELS_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_inBlack;
uniform float u_inWhite;
uniform float u_gamma;
uniform float u_outBlack;
uniform float u_outWhite;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 v = clamp((rgb - u_inBlack) / max(u_inWhite - u_inBlack, 1e-4), 0.0, 1.0);
  v = pow(v, vec3(1.0 / max(u_gamma, 0.05)));
  v = u_outBlack + v * (u_outWhite - u_outBlack);
  fragColor = vec4(clamp(v, 0.0, 1.0) * c.a, c.a);
}`;

export const HIGHLIGHTS_SHADOWS_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_shadows;
uniform float u_highlights;
uniform float u_shadowRange;
uniform float u_highlightRange;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  float shadowMask = 1.0 - smoothstep(0.0, max(u_shadowRange, 0.05), luma);
  float highlightMask = smoothstep(1.0 - max(u_highlightRange, 0.05), 1.0, luma);
  rgb += u_shadows * shadowMask * 0.45 * (1.0 - rgb);
  rgb *= 1.0 + u_highlights * highlightMask * 0.6;
  fragColor = vec4(clamp(rgb, 0.0, 1.0) * c.a, c.a);
}`;

export const CLARITY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_amount;
uniform float u_radius;
in vec2 v_texCoord;
out vec4 fragColor;
const vec2 TAPS[12] = vec2[](
  vec2(-0.326, -0.406), vec2(-0.840, -0.074), vec2(-0.696, 0.457),
  vec2(-0.203, 0.621), vec2(0.962, -0.195), vec2(0.473, -0.480),
  vec2(0.519, 0.767), vec2(0.185, -0.893), vec2(0.507, 0.064),
  vec2(0.896, 0.412), vec2(-0.322, -0.933), vec2(-0.792, -0.598)
);
float lumaOf(vec3 rgb) { return dot(rgb, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec2 px = max(u_radius, 1.0) / max(u_resolution, vec2(1.0));
  float luma = lumaOf(rgb);
  float localMean = luma;
  for (int i = 0; i < 12; i++) {
    vec4 tap = texture(u_input, v_texCoord + TAPS[i] * px);
    vec3 tapRgb = tap.a > 0.001 ? tap.rgb / tap.a : vec3(0.0);
    localMean += lumaOf(tapRgb);
  }
  localMean /= 13.0;
  float detail = luma - localMean;
  float midWeight = smoothstep(0.0, 0.25, luma) * (1.0 - smoothstep(0.75, 1.0, luma));
  float boosted = luma + detail * u_amount * 1.6 * midWeight;
  vec3 outRgb = rgb * (luma > 1e-4 ? boosted / luma : 1.0);
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const HSL_QUALIFY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_hueCenter;
uniform float u_hueWidth;
uniform float u_softness;
uniform float u_hueShift;
uniform float u_satMul;
uniform float u_lumaMul;
in vec2 v_texCoord;
out vec4 fragColor;
vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 hsv = rgb2hsv(rgb);
  float hueDeg = hsv.x * 360.0;
  float dist = abs(hueDeg - u_hueCenter);
  dist = min(dist, 360.0 - dist);
  float mask = 1.0 - smoothstep(u_hueWidth, u_hueWidth + max(u_softness, 0.5), dist);
  mask *= smoothstep(0.04, 0.18, hsv.y);
  vec3 adjusted = hsv;
  adjusted.x = fract((hueDeg + u_hueShift) / 360.0 + 1.0);
  adjusted.y = clamp(hsv.y * u_satMul, 0.0, 1.0);
  adjusted.z = clamp(hsv.z * u_lumaMul, 0.0, 1.0);
  vec3 outRgb = mix(rgb, hsv2rgb(adjusted), mask);
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const VIGNETTE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform float u_softness;
uniform float u_roundness;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  vec2 uv = v_texCoord * 2.0 - 1.0;
  uv.x *= mix(1.0, u_roundness, 0.5);
  float d = length(uv);
  float edge = 1.0 - u_amount * 0.85;
  float vig = smoothstep(edge, edge - max(u_softness, 0.01), d);
  fragColor = vec4(c.rgb * vig, c.a);
}`;

export const FILM_GRAIN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_amount;
uniform float u_size;
uniform float u_flicker;
uniform float u_warmth;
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
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  uint px = uint(clamp(floor(v_texCoord.x * u_resolution.x), 0.0, max(u_resolution.x - 1.0, 0.0)));
  uint py = uint(clamp(floor((1.0 - v_texCoord.y) * u_resolution.y), 0.0, max(u_resolution.y - 1.0, 0.0)));
  uint cellSize = max(1u, uint(floor(max(u_size, 1.0))));
  uint gx = px / cellSize;
  uint gy = py / cellSize;
  uint frameStep = uint(max(0.0, floor(u_time * 24.0 + 1e-4)));
  uint h = wangHash(gx ^ (gy * 0x9e3779b1u) ^ (frameStep * 0x85ebca6bu));
  float n = float(h & 0x00ffffffu) / 16777216.0;
  uint fhBits = wangHash(frameStep ^ 0x517cc1b7u);
  float flickerHash = float(fhBits & 0x00ffffffu) / 16777216.0 - 0.5;
  float gateGain = 1.0 + flickerHash * clamp(u_flicker, 0.0, 0.5) * 0.35;
  float grain = (n - 0.5) * 2.0 * u_amount;
  vec3 tint = vec3(1.0 + u_warmth * 0.35, 1.0 + u_warmth * 0.1, 1.0 - u_warmth * 0.25);
  vec3 rgb = c.rgb * gateGain + grain * tint * c.a;
  fragColor = vec4(clamp(rgb, 0.0, c.a), c.a);
}`;

export const HALFTONE_PRINT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_dotSize;
uniform float u_angle;
uniform float u_intensity;
uniform float u_contrast;
uniform vec3 u_inkColor;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = c;
    return;
  }
  vec3 src = c.rgb / c.a;
  float luma = dot(src, vec3(0.299, 0.587, 0.114));
  luma = clamp((luma - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  float rad = radians(u_angle);
  float cs = cos(rad);
  float sn = sin(rad);
  vec2 px = v_texCoord * u_resolution;
  vec2 rotPx = vec2(px.x * cs - px.y * sn, px.x * sn + px.y * cs);
  float cell = max(u_dotSize, 2.0);
  vec2 cellUv = mod(rotPx, cell) - cell * 0.5;
  float dist = length(cellUv);
  float radius = (1.0 - luma) * cell * 0.48;
  float dotMask = 1.0 - smoothstep(radius - 0.75, radius + 0.75, dist);
  vec3 printed = mix(src, src * mix(vec3(1.0), u_inkColor, 0.85), dotMask);
  vec3 finalRgb = mix(src, printed, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(finalRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const ARCHIVAL_VIGNETTE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform float u_softness;
uniform float u_roundness;
uniform vec3 u_tintColor;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = c;
    return;
  }
  vec3 src = c.rgb / c.a;
  vec2 uv = v_texCoord * 2.0 - 1.0;
  uv.x *= mix(1.0, u_roundness, 0.5);
  float d = length(uv);
  float edge = 1.15 - u_amount * 0.72;
  float mask = smoothstep(edge - max(u_softness, 0.05), edge + max(u_softness, 0.05) * 0.55, d);
  vec3 tinted = mix(src, src * (0.25 + 0.45 * u_tintColor), mask * clamp(u_amount, 0.0, 1.0));
  fragColor = vec4(clamp(tinted, 0.0, 1.0) * c.a, c.a);
}`;

export const INK_ROUGHEN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform float u_scale;
uniform float u_dryInk;
uniform float u_seed;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32 + u_seed);
  return fract(p.x * p.y);
}
float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
void main() {
  vec2 res = max(u_resolution, vec2(1.0));
  vec2 nUv = v_texCoord * max(u_scale, 2.0);
  float nx = valueNoise(nUv) - 0.5;
  float ny = valueNoise(nUv + vec2(17.3, 9.1)) - 0.5;
  vec2 disp = vec2(nx, ny) * (u_amount * 6.0) / res;
  vec2 sampleUv = clamp(v_texCoord + disp, vec2(0.0), vec2(1.0));
  vec4 c = texture(u_input, sampleUv);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  float fiber = valueNoise(v_texCoord * (u_scale * 3.5) + vec2(u_seed, u_seed * 0.7));
  float inkBreak = smoothstep(0.0, 0.45, fiber + (1.0 - clamp(u_dryInk, 0.0, 1.0)));
  vec3 src = c.rgb / c.a;
  float alpha = c.a * mix(1.0, inkBreak, clamp(u_dryInk, 0.0, 0.85) * 0.45);
  fragColor = vec4(src * alpha, alpha);
}`;

export const RGB_SPLIT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform float u_angle;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 dir = vec2(cos(u_angle), sin(u_angle)) * u_amount;
  float r = texture(u_input, v_texCoord + dir).r;
  float g = texture(u_input, v_texCoord).g;
  float b = texture(u_input, v_texCoord - dir).b;
  float a = texture(u_input, v_texCoord).a;
  fragColor = vec4(r, g, b, a);
}`;

export const GLITCH_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_blockSize;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
uint glitchWangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
float glitchHash(uint row, uint t, uint salt) {
  uint h = glitchWangHash(row ^ (t * 0x9e3779b1u) ^ salt);
  return float(h & 0x00ffffffu) / 16777216.0;
}
void main() {
  uint t = uint(max(0.0, floor(u_time * 12.0 + 1e-4)));
  uint row = uint(max(0.0, floor(v_texCoord.y * max(u_blockSize, 2.0))));
  float slice = glitchHash(row, t, 0x13579bdfu);
  float shift = 0.0;
  if (slice > 0.72) shift = (glitchHash(row, t, 0x2468ace0u) - 0.5) * 2.0 * u_intensity * 0.12;
  vec2 uv = v_texCoord + vec2(shift, 0.0);
  float ch = glitchHash(row, t, 0x369cf147u);
  vec4 c = texture(u_input, clamp(uv, 0.0, 1.0));
  if (ch > 0.88) {
    float r = texture(u_input, clamp(uv + vec2(u_intensity * 0.03, 0.0), 0.0, 1.0)).r;
    float b = texture(u_input, clamp(uv - vec2(u_intensity * 0.03, 0.0), 0.0, 1.0)).b;
    c.r = r; c.b = b;
  }
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  if (slice > 0.94) {
    vec3 straight = clamp(c.rgb / c.a, 0.0, 1.0);
    c.rgb = (1.0 - straight) * c.a;
  }
  fragColor = c;
}`;

export const BLOOM_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_threshold;
uniform float u_intensity;
uniform float u_radius;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 base = texture(u_input, v_texCoord);
  if (base.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 baseRgb = base.rgb / base.a;
  vec2 px = u_radius / max(u_resolution, vec2(1.0));
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      float w = exp(-0.5 * float(x * x + y * y));
      vec4 tap = texture(u_input, v_texCoord + vec2(float(x), float(y)) * px);
      vec3 s = tap.a > 0.001 ? tap.rgb / tap.a : vec3(0.0);
      float lum = dot(s, vec3(0.299, 0.587, 0.114));
      float m = smoothstep(u_threshold, u_threshold + 0.2, lum);
      acc += s * m * w;
      wsum += w;
    }
  }
  vec3 bloom = acc / max(wsum, 0.001);
  fragColor = vec4(clamp(baseRgb + bloom * u_intensity, 0.0, 1.0) * base.a, base.a);
}`;

export const PIXELATE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_blockSize;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float b = max(u_blockSize, 1.0);
  vec2 res = max(u_resolution, vec2(1.0));
  vec2 blocks = res / b;
  vec2 uv = (floor(v_texCoord * blocks) + 0.5) / blocks;
  fragColor = texture(u_input, uv);
}`;

export const POSTERIZE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_levels;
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
  float lv = max(u_levels, 2.0);
  vec3 g = (rgb - 0.5) * u_contrast + 0.5;
  vec3 p = floor(clamp(g, 0.0, 1.0) * (lv - 1.0) + 0.5) / (lv - 1.0);
  fragColor = vec4(clamp(p, 0.0, 1.0) * c.a, c.a);
}`;

export const DUOTONE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec3 u_shadowColor;
uniform vec3 u_highlightColor;
uniform float u_contrast;
uniform float u_intensity;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  float lum = dot(rgb, vec3(0.299, 0.587, 0.114));
  lum = clamp((lum - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  vec3 duo = mix(u_shadowColor, u_highlightColor, lum);
  vec3 outRgb = mix(rgb, duo, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const MIRROR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_mode;
uniform float u_axis;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 uv = v_texCoord;
  float m = floor(u_mode + 0.5);
  if (m < 0.5) {
    if (uv.x > u_axis) uv.x = u_axis - (uv.x - u_axis);
  } else if (m < 1.5) {
    if (uv.x < u_axis) uv.x = u_axis + (u_axis - uv.x);
  } else if (m < 2.5) {
    if (uv.y > u_axis) uv.y = u_axis - (uv.y - u_axis);
  } else {
    if (uv.y < u_axis) uv.y = u_axis + (u_axis - uv.y);
  }
  fragColor = texture(u_input, clamp(uv, 0.0, 1.0));
}`;

export const FISHEYE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_strength;
uniform float u_zoom;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 uv = v_texCoord * 2.0 - 1.0;
  float r = length(uv);
  float k = u_strength;
  float f = 1.0 + k * r * r;
  uv = uv * f / max(u_zoom, 0.2);
  uv = uv * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }
  fragColor = texture(u_input, uv);
}`;

export const KALEIDOSCOPE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_segments;
uniform float u_angle;
uniform float u_zoom;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 uv = v_texCoord - 0.5;
  float r = length(uv) / max(u_zoom, 0.2);
  float a = atan(uv.y, uv.x) + u_angle;
  float seg = max(u_segments, 2.0);
  float slice = 6.2831853 / seg;
  a = mod(a, slice);
  a = abs(a - slice * 0.5);
  vec2 p = vec2(cos(a), sin(a)) * r + 0.5;
  fragColor = texture(u_input, clamp(p, 0.0, 1.0));
}`;

export const EDGE_GLOW_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_strength;
uniform float u_width;
uniform float u_threshold;
uniform vec3 u_color;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
void main() {
  vec4 base = texture(u_input, v_texCoord);
  if (base.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 baseRgb = base.rgb / base.a;
  vec2 px = max(u_width, 0.5) / max(u_resolution, vec2(1.0));
  vec4 txp = texture(u_input, v_texCoord + vec2(px.x, 0.0));
  vec4 txn = texture(u_input, v_texCoord - vec2(px.x, 0.0));
  vec4 typ = texture(u_input, v_texCoord + vec2(0.0, px.y));
  vec4 tyn = texture(u_input, v_texCoord - vec2(0.0, px.y));
  float lx = lum(txp.a > 0.001 ? txp.rgb / txp.a : vec3(0.0)) - lum(txn.a > 0.001 ? txn.rgb / txn.a : vec3(0.0));
  float ly = lum(typ.a > 0.001 ? typ.rgb / typ.a : vec3(0.0)) - lum(tyn.a > 0.001 ? tyn.rgb / tyn.a : vec3(0.0));
  float e = length(vec2(lx, ly));
  e = smoothstep(u_threshold, u_threshold + 0.15, e);
  fragColor = vec4(clamp(baseRgb + u_color * e * u_strength, 0.0, 1.0) * base.a, base.a);
}`;

export const SOFT_BLUR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 px = u_amount / max(u_resolution, vec2(1.0));
  vec4 acc = vec4(0.0);
  acc += texture(u_input, v_texCoord) * 0.2;
  acc += texture(u_input, v_texCoord + vec2(px.x, 0.0)) * 0.15;
  acc += texture(u_input, v_texCoord - vec2(px.x, 0.0)) * 0.15;
  acc += texture(u_input, v_texCoord + vec2(0.0, px.y)) * 0.15;
  acc += texture(u_input, v_texCoord - vec2(0.0, px.y)) * 0.15;
  acc += texture(u_input, v_texCoord + px) * 0.1;
  acc += texture(u_input, v_texCoord - px) * 0.1;
  fragColor = acc;
}`;

export const LIGHT_LEAK_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
uniform float u_angle;
uniform float u_spread;
uniform vec3 u_tint;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec2 uv = v_texCoord - 0.5;
  float ca = cos(u_angle), sa = sin(u_angle);
  float x = uv.x * ca + uv.y * sa;
  float pulse = 0.85 + 0.15 * sin(u_time * 1.7);
  float band = exp(-pow(x / max(u_spread, 0.05), 2.0)) * pulse;
  vec3 leak = u_tint * band * u_intensity;
  vec3 outc = 1.0 - (1.0 - rgb) * (1.0 - leak);
  fragColor = vec4(clamp(outc, 0.0, 1.0) * c.a, c.a);
}`;

export const SEPIA_FRAG = `#version 300 es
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
  float g = dot(rgb, vec3(0.299, 0.587, 0.114));
  g = (g - 0.5) * u_contrast + 0.5;
  vec3 sep = vec3(
    clamp(g * 1.15 + 0.08, 0.0, 1.0),
    clamp(g * 0.95 + 0.02, 0.0, 1.0),
    clamp(g * 0.72, 0.0, 1.0)
  );
  vec3 outRgb = mix(rgb, sep, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const INVERT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_intensity;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_input, v_texCoord);
  if (c.a <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 rgb = c.rgb / c.a;
  vec3 inv = 1.0 - rgb;
  vec3 outRgb = mix(rgb, inv, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const HALFTONE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_dotSize;
uniform float u_contrast;
uniform float u_intensity;
uniform vec2 u_resolution;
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
  g = clamp((g - 0.5) * u_contrast + 0.5, 0.0, 1.0);
  float cell = max(u_dotSize, 2.0);
  vec2 px = v_texCoord * u_resolution;
  vec2 cellUv = mod(px, cell) - cell * 0.5;
  float dist = length(cellUv);
  float radius = (1.0 - g) * cell * 0.45;
  float dotMask = 1.0 - smoothstep(radius - 0.8, radius + 0.8, dist);
  vec3 halfTone = mix(vec3(1.0), vec3(0.05), dotMask);
  vec3 outRgb = mix(rgb, halfTone, clamp(u_intensity, 0.0, 1.0));
  fragColor = vec4(clamp(outRgb, 0.0, 1.0) * c.a, c.a);
}`;

export const MOTION_BLUR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_amount;
uniform float u_angle;
uniform vec2 u_resolution;
in vec2 v_texCoord;
out vec4 fragColor;
const int SAMPLES = 12;
void main() {
  vec2 dir = vec2(cos(u_angle), sin(u_angle)) / max(u_resolution, vec2(1.0));
  float a = u_amount * 8.0;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < SAMPLES; i++) {
    float t = (float(i) / float(SAMPLES - 1) - 0.5) * 2.0;
    acc += texture(u_input, clamp(v_texCoord + dir * a * t, 0.0, 1.0));
  }
  fragColor = acc / float(SAMPLES);
}`;

export const FX_FRAG_MAP: Record<string, string> = {
  'builtin:fx-local-gaussian-blur': GAUSSIAN_COPY_FRAG,
  'builtin:fx-luma-key': LUMA_KEY_FRAG,
  'builtin:fx-local-mosaic': LOCAL_MOSAIC_FRAG,
  'builtin:fx-magnify': MAGNIFY_FRAG,
  'builtin:fx-rect-mask': RECT_MASK_FRAG,
  'builtin:fx-circle-mask': CIRCLE_MASK_FRAG,
  'builtin:fx-crt': CRT_FRAG,
  'builtin:fx-ascii-rain': ASCII_RAIN_FRAG,
  'builtin:fx-shake': CAMERA_SHAKE_FRAG,
  'builtin:fx-tilt-shift': TILT_SHIFT_PASS1_FRAG,
  'builtin:fx-chroma-key': CHROMA_KEY_FRAG,
  'builtin:fx-color-wheels': COLOR_WHEELS_FRAG,
  'builtin:fx-levels': LEVELS_FRAG,
  'builtin:fx-highlights-shadows': HIGHLIGHTS_SHADOWS_FRAG,
  'builtin:fx-clarity': CLARITY_FRAG,
  'builtin:fx-hsl-qualify': HSL_QUALIFY_FRAG,
  'builtin:fx-vignette': VIGNETTE_FRAG,
  'builtin:fx-film-grain': FILM_GRAIN_FRAG,
  'builtin:fx-halftone-print': HALFTONE_PRINT_FRAG,
  'builtin:fx-archival-vignette': ARCHIVAL_VIGNETTE_FRAG,
  'builtin:fx-ink-roughen': INK_ROUGHEN_FRAG,
  'builtin:fx-rgb-split': RGB_SPLIT_FRAG,
  'builtin:fx-glitch': GLITCH_FRAG,
  'builtin:fx-bloom': BLOOM_FRAG,
  'builtin:fx-pixelate': PIXELATE_FRAG,
  'builtin:fx-posterize': POSTERIZE_FRAG,
  'builtin:fx-duotone': DUOTONE_FRAG,
  'builtin:fx-mirror': MIRROR_FRAG,
  'builtin:fx-fisheye': FISHEYE_FRAG,
  'builtin:fx-kaleidoscope': KALEIDOSCOPE_FRAG,
  'builtin:fx-edge-glow': EDGE_GLOW_FRAG,
  'builtin:fx-soft-blur': SOFT_BLUR_FRAG,
  'builtin:fx-light-leak': LIGHT_LEAK_FRAG,
  'builtin:fx-sepia': SEPIA_FRAG,
  'builtin:fx-invert': INVERT_FRAG,
  'builtin:fx-halftone': HALFTONE_FRAG,
  'builtin:fx-motion-blur': MOTION_BLUR_FRAG,
};
