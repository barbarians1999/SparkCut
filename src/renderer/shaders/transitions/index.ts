// All 21 builtin:tr-* visual transition GLSL ES 3.00 fragment shaders + custom-shader support.

import type { PlannedTransition } from '../../../core/contracts';
import type { GlslTransitionType, TransitionDirection } from '../../../core/types';
import type { UniformValue } from '../fx/index';

export const INK_BLEED_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_ratio;
uniform vec2 u_origin;
uniform float u_roughness;
in vec2 v_texCoord;
out vec4 fragColor;
uint inkWangHash(uint x) {
  x = (x ^ 61u) ^ (x >> 16u);
  x *= 9u;
  x = x ^ (x >> 4u);
  x *= 0x27d4eb2du;
  x = x ^ (x >> 15u);
  return x;
}
vec2 hash2(vec2 p) {
  uint ux = uint(int(p.x) + 4096);
  uint uy = uint(int(p.y) + 4096);
  uint hx = inkWangHash(ux ^ (uy * 0x9e3779b1u) ^ 0x632be59bu);
  uint hy = inkWangHash(ux ^ (uy * 0x85ebca6bu) ^ 0x9e3779b1u);
  return vec2(
    -1.0 + 2.0 * (float(hx & 0x00ffffffu) / 16777216.0),
    -1.0 + 2.0 * (float(hy & 0x00ffffffu) / 16777216.0)
  );
}
float gradientNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash2(i + vec2(0.0, 0.0)), f - vec2(0.0, 0.0));
  float b = dot(hash2(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
  float c = dot(hash2(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
  float d = dot(hash2(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
  float val = 0.0;
  float amp = 0.55;
  float freq = 1.0;
  for (int i = 0; i < 4; i++) {
    val += amp * gradientNoise(p * freq);
    amp *= 0.5;
    freq *= 2.05;
  }
  return val;
}
float cornerDist(vec2 origin, vec2 corner, float ratio) {
  vec2 d = (corner - origin) * vec2(ratio, 1.0);
  return length(d);
}
void main() {
  vec2 uv = v_texCoord;
  vec4 cOut = texture(u_outgoing, uv);
  vec4 cIn = texture(u_incoming, uv);
  if (u_progress <= 0.0001) { fragColor = cOut; return; }
  if (u_progress >= 0.9999) { fragColor = cIn; return; }
  vec2 origin = clamp(u_origin, 0.0, 1.0);
  vec2 delta = (uv - origin) * vec2(u_ratio, 1.0);
  float dist = length(delta);
  float maxDist = max(
    max(cornerDist(origin, vec2(0.0, 0.0), u_ratio), cornerDist(origin, vec2(1.0, 0.0), u_ratio)),
    max(cornerDist(origin, vec2(0.0, 1.0), u_ratio), cornerDist(origin, vec2(1.0, 1.0), u_ratio))
  );
  float macro = fbm(delta * 3.4);
  float fibers = fbm(delta * 13.5) * 0.28;
  float organic = (macro + fibers) * u_roughness;
  float pr = smoothstep(0.0, 1.0, u_progress);
  float radius = mix(-0.35 * u_roughness, maxDist + 0.45 * u_roughness, pr);
  float shape = dist - organic;
  float feather = 0.035;
  float mask = 1.0 - smoothstep(radius - feather, radius + feather, shape);
  float edgeBand = 1.0 - smoothstep(0.0, 0.07, abs(shape - radius));
  float endpointFade = smoothstep(0.0, 0.08, u_progress) * (1.0 - smoothstep(0.90, 1.0, u_progress));
  vec4 mixed = mix(cOut, cIn, mask);
  mixed.rgb = mix(mixed.rgb, mixed.rgb * 0.48 + vec3(0.05, 0.04, 0.035), edgeBand * 0.42 * endpointFade);
  fragColor = mixed;
}`;

export const ARCHIVAL_LINE_WIPE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec2 u_dir;
uniform vec3 u_lineColor;
uniform float u_lineWidthUv;
in vec2 v_texCoord;
out vec4 fragColor;
float hermiteEase(float t) {
  float c = clamp(t, 0.0, 1.0);
  return c * c * c * (10.0 - c * (15.0 - 6.0 * c));
}
void main() {
  vec2 uv = v_texCoord;
  vec4 cOut = texture(u_outgoing, uv);
  vec4 cIn = texture(u_incoming, uv);
  if (u_progress <= 0.0001) { fragColor = cOut; return; }
  if (u_progress >= 0.9999) { fragColor = cIn; return; }
  float p = hermiteEase(u_progress);
  float coord = 0.0;
  if (abs(u_dir.x) >= abs(u_dir.y)) {
    coord = u_dir.x >= 0.0 ? uv.x : (1.0 - uv.x);
  } else {
    coord = u_dir.y >= 0.0 ? uv.y : (1.0 - uv.y);
  }
  float lw = max(0.0006, u_lineWidthUv);
  float pos = p * (1.0 + lw * 2.0) - lw;
  float edge = smoothstep(pos + 0.0008, pos - 0.0008, coord);
  vec4 baseColor = mix(cOut, cIn, edge);
  float dist = abs(coord - pos);
  float lineAlpha = smoothstep(lw * 0.75, lw * 0.25, dist);
  float endpointFade = smoothstep(0.0, 0.05, u_progress) * smoothstep(1.0, 0.95, u_progress);
  vec3 finalRgb = mix(baseColor.rgb, u_lineColor, lineAlpha * endpointFade);
  fragColor = vec4(finalRgb, baseColor.a);
}`;

export const ANTICIPATION_ZOOM_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_windupAmount;
uniform float u_zoomAmount;
uniform float u_incomingStartScale;
in vec2 v_texCoord;
out vec4 fragColor;
#define PI 3.14159265359
vec4 getOutgoing(vec2 uv, float stretch) {
  vec4 col = vec4(0.0);
  const int SAMPLES = 16;
  for(int i = 0; i < SAMPLES; i++) {
    float f = float(i) / float(SAMPLES - 1);
    float s = 1.0 + stretch * f;
    vec2 suv = (uv - 0.5) / s + 0.5;
    col += texture(u_outgoing, suv);
  }
  return col / float(SAMPLES);
}
void main() {
  float p = u_progress;
  float windup = p < 0.3 ? sin(p * PI / 0.3) : 0.0;
  float punch = p >= 0.3 ? pow((p - 0.3) / 0.7, 3.0) : 0.0;
  float scaleOut = 1.0 - (windup * u_windupAmount) + (punch * u_zoomAmount);
  float stretch = punch * 2.0;
  vec2 uvOut = (v_texCoord - 0.5) / scaleOut + 0.5;
  vec4 colorOut = getOutgoing(uvOut, stretch);
  float outAlpha = 1.0 - smoothstep(0.4, 0.85, p);
  float easeOut = 1.0 - pow(1.0 - p, 4.0);
  float scaleIn = mix(u_incomingStartScale, 1.0, easeOut);
  vec2 uvIn = (v_texCoord - 0.5) / scaleIn + 0.5;
  vec4 colorIn = texture(u_incoming, uvIn);
  fragColor = mix(colorIn, colorOut, outAlpha);
}`;

export const CLEAN_LINE_WIPE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_lineWidth;
uniform vec3 u_lineColor;
uniform vec2 u_dir;
in vec2 v_texCoord;
out vec4 fragColor;
float customEase(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return t3 * (10.0 - 15.0 * t + 6.0 * t2);
}
void main() {
  vec4 cOut = texture(u_outgoing, v_texCoord);
  vec4 cIn  = texture(u_incoming, v_texCoord);
  if (u_progress <= 0.0001) { fragColor = cOut; return; }
  if (u_progress >= 0.9999) { fragColor = cIn; return; }
  float p = customEase(u_progress);
  float coord = 0.0;
  if (abs(u_dir.x) >= abs(u_dir.y)) {
    coord = u_dir.x >= 0.0 ? v_texCoord.x : (1.0 - v_texCoord.x);
  } else {
    coord = u_dir.y >= 0.0 ? v_texCoord.y : (1.0 - v_texCoord.y);
  }
  float lw = max(0.0006, u_lineWidth);
  float pos = p * (1.0 + lw * 2.0) - lw;
  vec4 baseColor = mix(cIn, cOut, step(pos, coord));
  float dist = abs(coord - pos);
  float line = smoothstep(lw, lw * 0.3, dist);
  vec3 finalColor = mix(baseColor.rgb, u_lineColor, line);
  fragColor = vec4(finalColor, baseColor.a);
}`;

export const CROSS_DISSOLVE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_easingAmount;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 outColor = texture(u_outgoing, v_texCoord);
  vec4 inColor = texture(u_incoming, v_texCoord);
  float smoothP = smoothstep(0.0, 1.0, u_progress);
  float p = mix(u_progress, smoothP, u_easingAmount);
  fragColor = mix(outColor, inColor, p);
}`;

export const DIP_TO_BLACK_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_blackDuration;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float halfDuration = u_blackDuration * 0.5;
  float outEnd = clamp(0.5 - halfDuration, 0.01, 0.49);
  float inStart = clamp(0.5 + halfDuration, 0.51, 0.99);
  float outAlpha = 1.0 - smoothstep(0.0, outEnd, u_progress);
  float inAlpha = smoothstep(inStart, 1.0, u_progress);
  vec4 outColor = texture(u_outgoing, v_texCoord);
  vec4 inColor = texture(u_incoming, v_texCoord);
  vec3 finalColor = (outColor.rgb * outAlpha) + (inColor.rgb * inAlpha);
  float finalAlpha = mix(outColor.a, inColor.a, u_progress);
  fragColor = vec4(finalColor, finalAlpha);
}`;

export const FLASH_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec3 u_flashColor;
uniform float u_flashHold;
uniform float u_overexposure;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float holdHalf = u_flashHold * 0.5;
  float holdStart = 0.5 - holdHalf;
  float holdEnd = 0.5 + holdHalf;
  float attack = smoothstep(0.0, holdStart, u_progress);
  float decay = 1.0 - smoothstep(holdEnd, 1.0, u_progress);
  float flashBase = min(attack, decay);
  float flashAmount = smoothstep(0.0, 1.0, flashBase);
  float texMix = step(0.5, u_progress);
  vec4 colorOut = texture(u_outgoing, v_texCoord);
  vec4 colorIn = texture(u_incoming, v_texCoord);
  vec4 baseColor = mix(colorOut, colorIn, texMix);
  vec3 exposed = baseColor.rgb * (1.0 + flashAmount * u_overexposure);
  vec3 finalColor = mix(exposed, u_flashColor, flashAmount);
  fragColor = vec4(clamp(finalColor, 0.0, 1.0), baseColor.a);
}`;

export const IMPACT_SHAKE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_shakeIntensity;
uniform float u_zoomPunch;
uniform float u_chromaticAmount;
in vec2 v_texCoord;
out vec4 fragColor;
float hash(float n) { return fract(sin(n) * 43758.5453123); }
float noise(float p) {
  float fl = floor(p);
  float fc = fract(p);
  float u = fc * fc * (3.0 - 2.0 * fc);
  return mix(hash(fl), hash(fl + 1.0), u);
}
vec3 sampleWithChromaticAberration(sampler2D tex, vec2 uv, float amount) {
  vec2 dir = uv - 0.5;
  float dist = length(dir);
  if (dist > 0.0) dir /= dist;
  vec2 offsetAmount = dir * amount * dist * 2.0;
  float r = texture(tex, uv + offsetAmount).r;
  float g = texture(tex, uv).g;
  float b = texture(tex, uv - offsetAmount).b;
  return vec3(r, g, b);
}
void main() {
  float distToCut = abs(u_progress - 0.5) * 2.0;
  float intensity = pow(1.0 - distToCut, 3.0);
  float scale = 1.0 + (u_zoomPunch - 1.0) * intensity;
  float t = u_progress * 80.0;
  vec2 shakeOffset = vec2(noise(t) * 2.0 - 1.0, noise(t + 42.0) * 2.0 - 1.0) * u_shakeIntensity * intensity;
  vec2 uv = (v_texCoord - 0.5) / scale + 0.5 + shakeOffset;
  vec3 color;
  float sourceAlpha;
  float currentChrom = u_chromaticAmount * intensity;
  if (u_progress >= 0.5) {
    color = sampleWithChromaticAberration(u_incoming, uv, currentChrom);
    sourceAlpha = texture(u_incoming, uv).a;
  } else {
    color = sampleWithChromaticAberration(u_outgoing, uv, currentChrom);
    sourceAlpha = texture(u_outgoing, uv).a;
  }
  float flash = pow(intensity, 8.0) * 0.4;
  color += vec3(flash);
  fragColor = vec4(clamp(color, 0.0, 1.0), sourceAlpha);
}`;

export const LUMA_BLEND_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_intensity;
uniform float u_additiveAmount;
uniform float u_threshold;
in vec2 v_texCoord;
out vec4 fragColor;
const float PI = 3.14159265359;
float luminance(vec3 color) { return dot(color, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  float p = smoothstep(0.0, 1.0, u_progress);
  vec4 cOut = texture(u_outgoing, v_texCoord);
  vec4 cIn = texture(u_incoming, v_texCoord);
  float lumaOut = luminance(cOut.rgb);
  float lumaIn = luminance(cIn.rgb);
  float curve = sin(p * PI);
  float maskOut = smoothstep(u_threshold, 1.0, lumaOut);
  float maskIn = smoothstep(u_threshold, 1.0, lumaIn);
  float boostOut = 1.0 + maskOut * u_intensity * curve;
  float boostIn = 1.0 + maskIn * u_intensity * curve;
  vec3 modOut = cOut.rgb * (1.0 - p) * boostOut;
  vec3 modIn = cIn.rgb * p * boostIn;
  vec3 screenBlend = 1.0 - (1.0 - clamp(modOut, 0.0, 1.0)) * (1.0 - clamp(modIn, 0.0, 1.0));
  vec3 addBlend = clamp(modOut + modIn, 0.0, 1.0);
  vec3 finalColor = mix(screenBlend, addBlend, u_additiveAmount);
  float finalAlpha = clamp(cOut.a * (1.0 - p) + cIn.a * p, 0.0, 1.0);
  fragColor = vec4(finalColor, finalAlpha);
}`;

export const ORGANIC_DISSOLVE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_ratio;
uniform float u_time;
uniform vec3 u_glowColor;
uniform float u_glowWidth;
uniform float u_depth;
in vec2 v_texCoord;
out vec4 fragColor;
vec2 hash2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
}
float gradientNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash2(i + vec2(0.0, 0.0)), f - vec2(0.0, 0.0));
  float b = dot(hash2(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
  float c = dot(hash2(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
  float d = dot(hash2(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p, float time) {
  float val = 0.0;
  float amp = 1.0;
  float freq = 1.0;
  for (int i = 0; i < 2; i++) {
    val += amp * gradientNoise(p * freq + time * 0.03);
    amp *= 0.5;
    freq *= 2.0;
  }
  return val;
}
void main() {
  float p = u_progress;
  float pr = smoothstep(0.0, 1.0, p);
  vec2 uv = v_texCoord;
  vec2 pos = uv * 2.0 - 1.0;
  pos.x *= u_ratio;
  float dist = length(pos);
  float n = fbm(pos * 0.8, u_time * 0.1);
  float shape = dist - n * u_depth;
  float maxDist = length(vec2(u_ratio, 1.0));
  float T = mix(-u_depth * 0.5, maxDist + u_depth * 0.8, pr);
  float edgeSoftness = 0.02;
  float inside = smoothstep(T + edgeSoftness, T - edgeSoftness, shape);
  float glowDist = abs(shape - T);
  float glow = smoothstep(u_glowWidth, 0.0, glowDist);
  glow = pow(glow, 1.6);
  vec4 colorOut = texture(u_outgoing, uv);
  vec4 colorIn = texture(u_incoming, uv);
  vec4 baseColor = mix(colorOut, colorIn, inside);
  float burn = smoothstep(u_glowWidth * 4.0, 0.0, shape - T);
  if (shape > T) {
    baseColor.rgb = mix(baseColor.rgb, vec3(0.0), burn * 0.4);
  }
  vec3 finalColor = baseColor.rgb + u_glowColor * glow * 2.5;
  fragColor = vec4(clamp(finalColor, 0.0, 1.0), baseColor.a);
}`;

export const PAGE_CURL_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_aspect;
uniform float u_radius;
uniform vec3 u_paperTint;
uniform float u_glossiness;
in vec2 v_texCoord;
out vec4 fragColor;
#define PI 3.14159265359
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i + vec2(0.0,0.0)), hash(i + vec2(1.0,0.0)), u.x),
             mix(hash(i + vec2(0.0,1.0)), hash(i + vec2(1.0,1.0)), u.x), u.y);
}
void main() {
  float p = u_progress < 0.5 ? 2.0 * u_progress * u_progress : 1.0 - pow(-2.0 * u_progress + 2.0, 2.0) / 2.0;
  vec2 uv = v_texCoord;
  vec2 aspect_uv = vec2(uv.x * u_aspect, uv.y);
  float angle_rad = 15.0 * PI / 180.0;
  vec2 dir = normalize(vec2(-cos(angle_rad), sin(angle_rad)));
  float d00 = dot(vec2(0.0, 0.0), dir);
  float d10 = dot(vec2(u_aspect, 0.0), dir);
  float d01 = dot(vec2(0.0, 1.0), dir);
  float d11 = dot(vec2(u_aspect, 1.0), dir);
  float min_d = min(min(d00, d10), min(d01, d11));
  float max_d = max(max(d00, d10), max(d01, d11));
  float fold_pos = mix(min_d - u_radius * 2.5, max_d + u_radius * 2.5, p);
  float d = dot(aspect_uv, dir) - fold_pos;
  vec4 color = texture(u_incoming, uv);
  if (d > u_radius) {
    color = texture(u_outgoing, uv);
    float shadow_out = smoothstep(u_radius, u_radius * 2.5, d);
    color.rgb *= mix(0.75, 1.0, shadow_out);
  } else if (d > 0.0) {
    float ratio = clamp(d / u_radius, 0.0, 1.0);
    float normal_z = sqrt(max(0.0, 1.0 - ratio * ratio));
    vec4 flat_color = texture(u_outgoing, uv);
    float ao = mix(0.25, 1.0, ratio);
    flat_color.rgb *= ao;
    float theta_bottom = asin(ratio);
    float L_bottom = u_radius * theta_bottom;
    vec2 aspect_uv_bottom = aspect_uv - dir * (d + L_bottom);
    vec2 uv_bottom = vec2(aspect_uv_bottom.x / u_aspect, aspect_uv_bottom.y);
    vec4 bottom_color = texture(u_outgoing, clamp(uv_bottom, 0.0, 1.0));
    vec3 N = vec3(-ratio, 0.0, normal_z);
    vec3 L = normalize(vec3(-0.6, 0.3, 0.7));
    float ndotl = max(0.0, dot(N, L));
    bottom_color.rgb *= mix(0.7, 1.1, normal_z);
    bottom_color.rgb += pow(ndotl, 64.0) * u_glossiness * 1.5;
    float edge_dist_b = min(min(uv_bottom.x, 1.0 - uv_bottom.x), min(uv_bottom.y, 1.0 - uv_bottom.y));
    float fw_b = max(fwidth(edge_dist_b), 0.001);
    float bottom_alpha = smoothstep(-fw_b, fw_b, edge_dist_b);
    float thickness = 0.004;
    float is_edge_b = 1.0 - smoothstep(thickness - fw_b, thickness + fw_b, edge_dist_b);
    bottom_color.rgb = mix(bottom_color.rgb, u_paperTint, is_edge_b);
    float theta_top = PI - asin(ratio);
    float L_top = u_radius * theta_top;
    vec2 aspect_uv_top = aspect_uv - dir * (d + L_top);
    vec2 uv_top = vec2(aspect_uv_top.x / u_aspect, aspect_uv_top.y);
    float grain = noise(uv_top * 300.0) * 0.06 + noise(uv_top * 900.0) * 0.04;
    vec3 top_color_rgb = u_paperTint * (1.0 - grain) * mix(0.9, 0.5, normal_z);
    vec4 top_color = vec4(top_color_rgb, flat_color.a);
    float edge_dist_t = min(min(uv_top.x, 1.0 - uv_top.x), min(uv_top.y, 1.0 - uv_top.y));
    float fw_t = max(fwidth(edge_dist_t), 0.001);
    float top_alpha = smoothstep(-fw_t, fw_t, edge_dist_t);
    float is_edge_t = 1.0 - smoothstep(thickness - fw_t, thickness + fw_t, edge_dist_t);
    top_color.rgb = mix(top_color.rgb, u_paperTint * 1.1, is_edge_t);
    color = flat_color;
    if (edge_dist_b > -fw_b) color = mix(color, bottom_color, bottom_alpha);
    if (edge_dist_t > -fw_t) color = mix(color, top_color, top_alpha);
  } else {
    float dist = -d;
    float contact_shadow = smoothstep(u_radius * 0.4, 0.0, dist);
    float diffuse_shadow = smoothstep(u_radius * 3.0, 0.0, dist);
    float combined_shadow = mix(1.0, 0.2, contact_shadow * 0.75 + diffuse_shadow * 0.5);
    color.rgb *= combined_shadow;
  }
  fragColor = vec4(clamp(color.rgb, 0.0, 1.0), color.a);
}`;

export const RACK_FOCUS_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_aspect;
uniform float u_blurStrength;
uniform float u_chromaticAberration;
uniform float u_contrastLoss;
in vec2 v_texCoord;
out vec4 fragColor;
vec3 sampleRackBokeh(
  sampler2D tex,
  vec2 baseUv,
  float radius,
  float aspect,
  vec2 caR,
  vec2 caB
) {
  vec3 col = vec3(0.0);
  float tot = 0.0;
  for (int i = 0; i < 24; i++) {
    float r = sqrt((float(i) + 0.5) / 24.0);
    float theta = float(i) * 2.39996323;
    vec2 offset = vec2(cos(theta), sin(theta)) * r * radius;
    offset.y *= aspect;
    vec2 uvR = clamp(baseUv + offset + caR, 0.0, 1.0);
    vec2 uvG = clamp(baseUv + offset, 0.0, 1.0);
    vec2 uvB = clamp(baseUv + offset + caB, 0.0, 1.0);
    float weight = 1.0 + r * r * 0.5;
    col += vec3(texture(tex, uvR).r, texture(tex, uvG).g, texture(tex, uvB).b) * weight;
    tot += weight;
  }
  return col / tot;
}
void main() {
  float p = u_progress;
  float peak = 0.45;
  float x = (p < peak) ? (p / peak) : ((1.0 - p) / (1.0 - peak));
  float blurAmt = smoothstep(0.0, 1.0, x);
  float mixV = smoothstep(0.35, 0.55, p);
  float maxRadius = u_blurStrength * 0.08;
  float radius = blurAmt * maxRadius;
  vec2 dir = v_texCoord - 0.5;
  vec3 col;
  if (radius <= 0.0005) {
    col = mixV <= 0.0001
      ? texture(u_outgoing, v_texCoord).rgb
      : mixV >= 0.9999
        ? texture(u_incoming, v_texCoord).rgb
        : mix(texture(u_outgoing, v_texCoord).rgb, texture(u_incoming, v_texCoord).rgb, mixV);
  } else {
    vec2 caR = dir * u_chromaticAberration * 0.05 * blurAmt;
    vec2 caB = -dir * u_chromaticAberration * 0.05 * blurAmt;
    if (mixV <= 0.0001) {
      col = sampleRackBokeh(u_outgoing, v_texCoord, radius, u_aspect, caR, caB);
    } else if (mixV >= 0.9999) {
      col = sampleRackBokeh(u_incoming, v_texCoord, radius, u_aspect, caR, caB);
    } else {
      col = mix(
        sampleRackBokeh(u_outgoing, v_texCoord, radius, u_aspect, caR, caB),
        sampleRackBokeh(u_incoming, v_texCoord, radius, u_aspect, caR, caB),
        mixV
      );
    }
  }
  vec3 veilingColor = vec3(0.5, 0.48, 0.45);
  col = mix(col, veilingColor, u_contrastLoss * blurAmt * 0.6);
  vec2 physDir = vec2(dir.x, dir.y * u_aspect);
  float dist = length(physDir);
  float vignette = 1.0 - (dist * dist) * 1.5 * blurAmt;
  col *= clamp(vignette, 0.0, 1.0);
  col *= 1.0 + blurAmt * 0.2;
  float sourceAlpha = mixV <= 0.0001
    ? texture(u_outgoing, v_texCoord).a
    : mixV >= 0.9999
      ? texture(u_incoming, v_texCoord).a
      : mix(texture(u_outgoing, v_texCoord).a, texture(u_incoming, v_texCoord).a, mixV);
  fragColor = vec4(clamp(col, 0.0, 1.0), sourceAlpha);
}`;

export const SOFT_WIPE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_feather;
uniform float u_parallax;
in vec2 v_texCoord;
out vec4 fragColor;
float easeInOutCubic(float t) {
  return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0;
}
void main() {
  float p = easeInOutCubic(u_progress);
  float f = max(u_feather, 0.001);
  float wipePos = p * (1.0 + f) - f;
  float mixVal = smoothstep(wipePos, wipePos + f, v_texCoord.x);
  vec2 uvOut = clamp(v_texCoord - vec2(p * u_parallax, 0.0), 0.0, 1.0);
  vec2 uvIn = clamp(v_texCoord + vec2((1.0 - p) * u_parallax, 0.0), 0.0, 1.0);
  vec4 colorOut = texture(u_outgoing, uvOut);
  vec4 colorIn = texture(u_incoming, uvIn);
  float shadow = 1.0 - (sin(mixVal * 3.14159265) * 0.15);
  fragColor = mix(colorIn, colorOut, mixVal);
  fragColor.rgb *= shadow;
}`;

export const WHIP_PAN_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec2 u_dir;
uniform float u_blurStrength;
uniform float u_bounceback;
in vec2 v_texCoord;
out vec4 fragColor;
const int SAMPLES = 32;
vec4 getScene(vec2 uv, float offset) {
  vec2 tapeUV = uv + u_dir * offset;
  vec2 uvA = clamp(tapeUV, 0.0, 1.0);
  vec2 uvB = clamp(tapeUV - u_dir, 0.0, 1.0);
  vec4 cA = texture(u_outgoing, uvA);
  vec4 cB = texture(u_incoming, uvB);
  float mask = 0.0;
  if (u_dir.x > 0.5) mask = smoothstep(0.99, 1.01, tapeUV.x);
  else if (u_dir.x < -0.5) mask = smoothstep(0.01, -0.01, tapeUV.x);
  else if (u_dir.y > 0.5) mask = smoothstep(0.99, 1.01, tapeUV.y);
  else if (u_dir.y < -0.5) mask = smoothstep(0.01, -0.01, tapeUV.y);
  return mix(cA, cB, mask);
}
float ease(float t, float bounce) {
  if (t < 0.5) return 4.0 * t * t * t;
  float f = (t - 1.0) * 2.0;
  float b = bounce * 5.0;
  return 1.0 + 0.5 * (f * f * ((b + 1.0) * f + b));
}
void main() {
  float offset = ease(u_progress, u_bounceback);
  float offsetNext = ease(clamp(u_progress + 0.01, 0.0, 1.0), u_bounceback);
  float offsetPrev = ease(clamp(u_progress - 0.01, 0.0, 1.0), u_bounceback);
  float velocity = (offsetNext - offsetPrev) / 0.02;
  float jitter = fract(sin(dot(v_texCoord, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  vec4 color = vec4(0.0);
  float blurLength = velocity * u_blurStrength;
  for (int i = 0; i < SAMPLES; i++) {
    float f = (float(i) + jitter + 0.5) / float(SAMPLES);
    float sampleOffset = offset + blurLength * (f - 0.5);
    color += getScene(v_texCoord, sampleOffset);
  }
  fragColor = color / float(SAMPLES);
}`;

export const CIRCLE_WIPE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_feather;
uniform vec2 u_center;
uniform float u_aspect;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 a = texture(u_outgoing, v_texCoord);
  vec4 b = texture(u_incoming, v_texCoord);
  float aspect = max(u_aspect, 0.1);
  vec2 d = (v_texCoord - u_center) * vec2(aspect, 1.0);
  float r = length(d);
  float maxR = length(vec2(aspect, 1.0) * 0.72);
  float edge = u_progress * maxR;
  float soft = max(u_feather, 0.001);
  float m = smoothstep(edge - soft, edge + soft, r);
  fragColor = mix(b, a, m);
}`;

export const RADIAL_BLUR_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_blurStrength;
uniform vec2 u_center;
in vec2 v_texCoord;
out vec4 fragColor;
const int SAMPLES = 16;
vec4 radialSample(sampler2D tex, vec2 uv, float strength) {
  vec2 dir = uv - u_center;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < SAMPLES; i++) {
    float t = float(i) / float(SAMPLES - 1);
    vec2 p = u_center + dir * (1.0 - strength * t);
    acc += texture(tex, clamp(p, 0.0, 1.0));
  }
  return acc / float(SAMPLES);
}
void main() {
  float p = smoothstep(0.0, 1.0, u_progress);
  float blur = u_blurStrength * sin(p * 3.14159265);
  float outScale = 1.0 + p * 0.35;
  float inScale = 1.0 + (1.0 - p) * 0.35;
  vec2 outUv = u_center + (v_texCoord - u_center) * outScale;
  vec2 inUv = u_center + (v_texCoord - u_center) * inScale;
  vec4 a = radialSample(u_outgoing, outUv, blur);
  vec4 b = radialSample(u_incoming, inUv, blur);
  fragColor = mix(a, b, p);
}`;

export const GLITCH_CUT_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_intensity;
uniform float u_time;
in vec2 v_texCoord;
out vec4 fragColor;
float hash(float n) { return fract(sin(n) * 43758.5453123); }
void main() {
  float p = u_progress;
  float chaos = u_intensity * (1.0 - abs(p * 2.0 - 1.0));
  float band = floor(v_texCoord.y * (18.0 + chaos * 40.0));
  float h = hash(band + floor(u_time * 60.0) + p * 20.0);
  float shift = (h - 0.5) * 0.12 * chaos;
  vec2 uvA = vec2(clamp(v_texCoord.x + shift, 0.0, 1.0), v_texCoord.y);
  vec2 uvB = vec2(clamp(v_texCoord.x - shift * 0.7, 0.0, 1.0), v_texCoord.y);
  vec4 a = texture(u_outgoing, uvA);
  vec4 b = texture(u_incoming, uvB);
  float rgb = 0.01 * chaos;
  a.r = texture(u_outgoing, clamp(uvA + vec2(rgb, 0.0), 0.0, 1.0)).r;
  a.b = texture(u_outgoing, clamp(uvA - vec2(rgb, 0.0), 0.0, 1.0)).b;
  b.r = texture(u_incoming, clamp(uvB + vec2(rgb, 0.0), 0.0, 1.0)).r;
  b.b = texture(u_incoming, clamp(uvB - vec2(rgb, 0.0), 0.0, 1.0)).b;
  float m = smoothstep(0.25, 0.75, p + (h - 0.5) * 0.2 * chaos);
  fragColor = mix(a, b, m);
}`;

export const DIP_TO_COLOR_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec3 u_color;
uniform float u_hold;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 outColor = texture(u_outgoing, v_texCoord);
  vec4 inColor = texture(u_incoming, v_texCoord);
  vec3 fill = u_color;
  float hold = clamp(u_hold, 0.0, 0.5);
  float halfHold = hold * 0.5;
  float outEnd = clamp(0.5 - halfHold, 0.05, 0.49);
  float inStart = clamp(0.5 + halfHold, 0.51, 0.95);
  float outAlpha = 1.0 - smoothstep(0.0, outEnd, u_progress);
  float inAlpha = smoothstep(inStart, 1.0, u_progress);
  float colorAlpha = max(0.0, 1.0 - outAlpha - inAlpha);
  vec3 finalColor = outColor.rgb * outAlpha + inColor.rgb * inAlpha + fill * colorAlpha;
  fragColor = vec4(clamp(finalColor, 0.0, 1.0), mix(outColor.a, inColor.a, u_progress));
}`;

export const MOSAIC_REVEAL_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform float u_aspect;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 a = texture(u_outgoing, v_texCoord);
  vec4 b = texture(u_incoming, v_texCoord);
  if (u_progress <= 0.0) { fragColor = a; return; }
  if (u_progress >= 1.0) { fragColor = b; return; }
  vec2 cell = floor(v_texCoord * vec2(12.0 * max(u_aspect, 0.1), 12.0));
  float seed = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
  float threshold = 0.04 + seed * 0.84;
  float reveal = smoothstep(threshold, threshold + 0.12, u_progress);
  fragColor = mix(a, b, reveal);
}`;

export const BLINDS_REVEAL_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec2 u_axis;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 a = texture(u_outgoing, v_texCoord);
  vec4 b = texture(u_incoming, v_texCoord);
  if (u_progress <= 0.0) { fragColor = a; return; }
  if (u_progress >= 1.0) { fragColor = b; return; }
  float position = dot(v_texCoord, u_axis);
  float distanceToCenter = abs(fract(position * 10.0) - 0.5) * 2.0;
  float p = u_progress * u_progress * (3.0 - 2.0 * u_progress);
  float reveal = 1.0 - smoothstep(p - 0.025, p + 0.025, distanceToCenter);
  fragColor = mix(a, b, reveal);
}`;

export const SPLIT_SLIDE_TR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_outgoing;
uniform sampler2D u_incoming;
uniform float u_progress;
uniform vec2 u_axis;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 uv = v_texCoord;
  if (u_progress <= 0.0) { fragColor = texture(u_outgoing, uv); return; }
  if (u_progress >= 1.0) { fragColor = texture(u_incoming, uv); return; }
  float p = u_progress * u_progress * (3.0 - 2.0 * u_progress);
  float position = dot(uv, u_axis);
  float side = position < 0.5 ? 1.0 : -1.0;
  float shifted = position + side * p * 0.5;
  bool remains = position < 0.5 ? shifted < 0.5 : shifted >= 0.5;
  fragColor = remains ? texture(u_outgoing, clamp(uv + u_axis * side * p * 0.5, 0.0, 1.0)) : texture(u_incoming, uv);
}`;

function hexToRgbUnit(
  hex: string | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  const clean = typeof hex === 'string' ? hex.trim().replace(/^#/, '') : '';
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r / 255, g / 255, b / 255];
    }
  }
  return fallback;
}

export interface TransitionUniformCtx {
  time: number;
  aspect: number;
  direction: TransitionDirection;
  width: number;
  height: number;
  originX?: number;
  originY?: number;
  lineColor?: string;
  lineWidthPx?: number;
}

export interface TransitionShaderEntry {
  frag: string;
  uniforms: (ctx: TransitionUniformCtx) => Record<string, UniformValue>;
}

export const TRANSITION_SHADERS: Record<GlslTransitionType, TransitionShaderEntry> = {
  'ink-bleed': {
    frag: INK_BLEED_TR_FRAG,
    uniforms: ({ aspect, originX, originY }) => ({
      u_ratio: aspect,
      u_origin: [
        typeof originX === 'number' && Number.isFinite(originX) ? Math.max(0, Math.min(1, originX)) : 0.5,
        typeof originY === 'number' && Number.isFinite(originY) ? Math.max(0, Math.min(1, originY)) : 0.5,
      ],
      u_roughness: 0.55,
    }),
  },
  'archival-line-wipe': {
    frag: ARCHIVAL_LINE_WIPE_TR_FRAG,
    uniforms: ({ direction, width, height, lineColor, lineWidthPx }) => {
      const axisLen =
        direction === 'up' || direction === 'down' ? Math.max(1, height) : Math.max(1, width);
      const px =
        typeof lineWidthPx === 'number' && Number.isFinite(lineWidthPx)
          ? Math.max(1, Math.min(12, lineWidthPx))
          : 2.5;
      return {
        u_dir:
          direction === 'right'
            ? [-1, 0]
            : direction === 'up'
              ? [0, 1]
              : direction === 'down'
                ? [0, -1]
                : [1, 0],
        u_lineColor: hexToRgbUnit(lineColor, [0.651, 0.129, 0.129]),
        u_lineWidthUv: px / axisLen,
      };
    },
  },
  'anticipation-zoom': {
    frag: ANTICIPATION_ZOOM_TR_FRAG,
    uniforms: () => ({
      u_windupAmount: 0.15,
      u_zoomAmount: 6,
      u_incomingStartScale: 0.8,
    }),
  },
  'clean-line-wipe': {
    frag: CLEAN_LINE_WIPE_TR_FRAG,
    uniforms: ({ direction, width, height, lineColor, lineWidthPx }) => {
      const axisLen =
        direction === 'up' || direction === 'down' ? Math.max(1, height) : Math.max(1, width);
      const px =
        typeof lineWidthPx === 'number' && Number.isFinite(lineWidthPx)
          ? Math.max(1, Math.min(20, lineWidthPx))
          : 3.5;
      return {
        u_dir:
          direction === 'right'
            ? [-1, 0]
            : direction === 'up'
              ? [0, 1]
              : direction === 'down'
                ? [0, -1]
                : [1, 0],
        u_lineWidth: Math.max(0.0006, px / axisLen),
        u_lineColor: hexToRgbUnit(lineColor, [1, 1, 1]),
      };
    },
  },
  'cross-dissolve': {
    frag: CROSS_DISSOLVE_TR_FRAG,
    uniforms: () => ({ u_easingAmount: 1 }),
  },
  'dip-to-black': {
    frag: DIP_TO_BLACK_TR_FRAG,
    uniforms: () => ({ u_blackDuration: 0.2 }),
  },
  flash: {
    frag: FLASH_TR_FRAG,
    uniforms: () => ({ u_flashColor: [1, 1, 1], u_flashHold: 0.1, u_overexposure: 2 }),
  },
  'impact-shake': {
    frag: IMPACT_SHAKE_TR_FRAG,
    uniforms: () => ({ u_shakeIntensity: 0.03, u_zoomPunch: 1.08, u_chromaticAmount: 0.01 }),
  },
  'luma-blend': {
    frag: LUMA_BLEND_TR_FRAG,
    uniforms: () => ({ u_intensity: 2, u_additiveAmount: 0.5, u_threshold: 0.3 }),
  },
  'organic-dissolve': {
    frag: ORGANIC_DISSOLVE_TR_FRAG,
    uniforms: ({ time, aspect }) => ({
      u_ratio: aspect,
      u_time: time,
      u_glowWidth: 0.05,
      u_depth: 1.8,
      u_glowColor: [1.0, 0.55, 0.18],
    }),
  },
  'page-curl': {
    frag: PAGE_CURL_TR_FRAG,
    uniforms: () => ({
      u_radius: 0.12,
      u_glossiness: 0.6,
      u_paperTint: [0.97, 0.95, 0.9],
    }),
  },
  'rack-focus': {
    frag: RACK_FOCUS_TR_FRAG,
    uniforms: () => ({
      u_blurStrength: 0.5,
      u_chromaticAberration: 0.4,
      u_contrastLoss: 0.2,
    }),
  },
  'soft-wipe': {
    frag: SOFT_WIPE_TR_FRAG,
    uniforms: () => ({ u_feather: 0.4, u_parallax: 0.05 }),
  },
  'whip-pan': {
    frag: WHIP_PAN_TR_FRAG,
    uniforms: ({ direction }) => ({
      u_dir:
        direction === 'right'
          ? [-1, 0]
          : direction === 'up'
            ? [0, -1]
            : direction === 'down'
              ? [0, 1]
              : [1, 0],
      u_blurStrength: 0.15,
      u_bounceback: 0.1,
    }),
  },
  'circle-wipe': {
    frag: CIRCLE_WIPE_TR_FRAG,
    uniforms: () => ({ u_feather: 0.04, u_center: [0.5, 0.5] }),
  },
  'radial-blur': {
    frag: RADIAL_BLUR_TR_FRAG,
    uniforms: () => ({ u_blurStrength: 0.22, u_center: [0.5, 0.5] }),
  },
  'glitch-cut': {
    frag: GLITCH_CUT_TR_FRAG,
    uniforms: ({ time }) => ({ u_intensity: 1, u_time: time }),
  },
  'dip-to-color': {
    frag: DIP_TO_COLOR_TR_FRAG,
    uniforms: () => ({ u_color: [0.95, 0.38, 0.14], u_hold: 0.12 }),
  },
  'mosaic-reveal': {
    frag: MOSAIC_REVEAL_TR_FRAG,
    uniforms: () => ({}),
  },
  'blinds-reveal': {
    frag: BLINDS_REVEAL_TR_FRAG,
    uniforms: ({ direction }) => ({
      u_axis: direction === 'up' || direction === 'down' ? [0, 1] : [1, 0],
    }),
  },
  'split-slide': {
    frag: SPLIT_SLIDE_TR_FRAG,
    uniforms: ({ direction }) => ({
      u_axis: direction === 'up' || direction === 'down' ? [0, 1] : [1, 0],
    }),
  },
};

export function resolveTransitionShader(
  tr: PlannedTransition,
  ctx: TransitionUniformCtx,
): { frag: string; uniforms: Record<string, UniformValue> } {
  if (tr.type === 'custom-shader' && tr.customFrag) {
    return {
      frag: tr.customFrag,
      uniforms: { ...(tr.customUniforms ?? {}), u_time: ctx.time },
    };
  }
  const entry =
    TRANSITION_SHADERS[tr.type as GlslTransitionType] ?? TRANSITION_SHADERS['cross-dissolve'];
  return {
    frag: entry.frag,
    uniforms: entry.uniforms(ctx),
  };
}
