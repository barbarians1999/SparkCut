// Common WebGL2 color pipeline constants, vertex shaders, and unified compositing fragment shaders
// (fit placement, filters + archivalCard + fades, 5 masks, layer outline/shadow, 12 blend modes, mosaic, Y-flip).

import type { ClipBlendMode } from '../../core/types';

/** Player and export both upload media as sRGB bytes without browser conversion. */
export const GL_COLOR_PIPELINE = Object.freeze({
  texture: 'srgb',
  framebuffer: 'srgb',
  unpackConversion: 'none',
} as const);

export const VERTEX_300 = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}`;

export const VERTEX_100 = `attribute vec2 a_position;
attribute vec2 a_texCoord;
varying vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}`;

export const VERTEX_300_PROJECTIVE = `#version 300 es
uniform mat4 u_mvp;
in vec2 a_posPx;
in vec2 a_texCoord;
out vec2 v_texCoord;
void main() {
  gl_Position = u_mvp * vec4(a_posPx, 0.0, 1.0);
  v_texCoord = a_texCoord;
}`;

export const PASSTHROUGH_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  fragColor = texture(u_input, v_texCoord);
}`;

export const Y_FLIP_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  fragColor = texture(u_input, vec2(v_texCoord.x, 1.0 - v_texCoord.y));
}`;

export const SOURCE_OPACITY_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform float u_opacity;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec4 color = texture(u_input, v_texCoord);
  float a = clamp(u_opacity, 0.0, 1.0);
  fragColor = vec4(color.rgb * a, color.a * a);
}`;

/** Place a source texture into canvas coordinates with contain/cover fit (outputs premultiplied RGBA). */
export const FIT_PLACE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_srcSize;
uniform vec2 u_dstSize;
uniform int u_cover; // 0 = contain, 1 = cover
uniform float u_overscan;
uniform float u_straightAlpha; // 1.0 if raw texture is straight alpha, 0.0 if already premultiplied
uniform vec4 u_subRectPx; // [ox, oy, sw, sh] top-down pixels inside full u_srcSize
uniform vec2 u_motionPivot; // top-down pivot in u_srcSize space
uniform vec2 u_motionTranslate; // top-down translate in u_srcSize space
uniform float u_motionScale;
uniform float u_motionOpacity;
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float op = clamp(u_motionOpacity, 0.0, 1.0);
  if (op <= 0.002) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 dstPx = v_texCoord * u_dstSize;
  float scale = u_cover == 1
    ? max(u_dstSize.x / max(u_srcSize.x, 1.0), u_dstSize.y / max(u_srcSize.y, 1.0))
    : min(u_dstSize.x / max(u_srcSize.x, 1.0), u_dstSize.y / max(u_srcSize.y, 1.0));
  scale *= max(u_overscan, 0.001);
  vec2 drawn = u_srcSize * scale;
  vec2 offset = (u_dstSize - drawn) * 0.5;
  vec2 srcUv = (dstPx - offset) / max(drawn, vec2(1.0));
  if (srcUv.x < 0.0 || srcUv.x > 1.0 || srcUv.y < 0.0 || srcUv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 logicalPx = vec2(srcUv.x * u_srcSize.x, (1.0 - srcUv.y) * u_srcSize.y);
  float ms = abs(u_motionScale) > 0.0001 ? u_motionScale : 1.0;
  vec2 srcPx = u_motionPivot + (logicalPx - u_motionPivot - u_motionTranslate) / ms;
  vec2 subUv = vec2(
    (srcPx.x - u_subRectPx.x) / max(u_subRectPx.z, 1.0),
    1.0 - (srcPx.y - u_subRectPx.y) / max(u_subRectPx.w, 1.0)
  );
  if (subUv.x < 0.0 || subUv.x > 1.0 || subUv.y < 0.0 || subUv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec4 c = texture(u_input, subUv);
  if (u_straightAlpha > 0.5) {
    c.rgb *= c.a;
  }
  fragColor = c * op;
}`;

/**
 * Place an NV12 (Y R8 + interleaved UV RG8) source surface into canvas coordinates
 * with contain/cover fit and color-space/range conversion (outputs premultiplied RGBA).
 */
export const NV12_FIT_PLACE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_yTex;
uniform sampler2D u_uvTex;
uniform vec2 u_srcSize;
uniform vec2 u_dstSize;
uniform int u_cover; // 0 = contain, 1 = cover
uniform float u_overscan;
uniform int u_colorSpace; // 0 = bt709, 1 = bt601, 2 = bt2020
uniform int u_colorRange; // 0 = tv, 1 = pc
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  vec2 dstPx = v_texCoord * u_dstSize;
  float scale = u_cover == 1
    ? max(u_dstSize.x / max(u_srcSize.x, 1.0), u_dstSize.y / max(u_srcSize.y, 1.0))
    : min(u_dstSize.x / max(u_srcSize.x, 1.0), u_dstSize.y / max(u_srcSize.y, 1.0));
  scale *= max(u_overscan, 0.001);
  vec2 drawn = u_srcSize * scale;
  vec2 offset = (u_dstSize - drawn) * 0.5;
  vec2 srcUv = (dstPx - offset) / max(drawn, vec2(1.0));
  if (srcUv.x < 0.0 || srcUv.x > 1.0 || srcUv.y < 0.0 || srcUv.y > 1.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 sampleUv = vec2(srcUv.x, 1.0 - srcUv.y);
  float yRaw = texture(u_yTex, sampleUv).r;
  vec2 uvRaw = texture(u_uvTex, sampleUv).rg;
  float Y;
  float Cb;
  float Cr;
  if (u_colorRange == 1) {
    Y = yRaw;
    Cb = uvRaw.x - (128.0 / 255.0);
    Cr = uvRaw.y - (128.0 / 255.0);
  } else {
    Y = (yRaw - (16.0 / 255.0)) * (255.0 / 219.0);
    Cb = (uvRaw.x - (128.0 / 255.0)) * (255.0 / 224.0);
    Cr = (uvRaw.y - (128.0 / 255.0)) * (255.0 / 224.0);
  }
  vec3 rgb;
  if (u_colorSpace == 1) {
    // BT.601
    rgb = vec3(
      Y + 1.402 * Cr,
      Y - 0.344136 * Cb - 0.714136 * Cr,
      Y + 1.772 * Cb
    );
  } else if (u_colorSpace == 2) {
    // BT.2020
    rgb = vec3(
      Y + 1.4746 * Cr,
      Y - 0.164553 * Cb - 0.571353 * Cr,
      Y + 1.8814 * Cb
    );
  } else {
    // BT.709
    rgb = vec3(
      Y + 1.5748 * Cr,
      Y - 0.187324 * Cb - 0.468124 * Cr,
      Y + 1.8556 * Cb
    );
  }
  fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;

/**
 * Pack a top-down opaque RGBA master texture (W x H, W % 4 == 0, H % 2 == 0)
 * into a packed RGBA8 FBO of size (W / 4) x (H + H / 2) representing BT.709 TV NV12.
 */
export const RGBA_TO_NV12_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_srcSize;
in vec2 v_texCoord;
out vec4 fragColor;

vec3 rgbToYCbCr709Tv(vec3 rgb) {
  float y = 16.0 / 255.0 + (219.0 / 255.0) * dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  float cb = 128.0 / 255.0 + (224.0 / 255.0) * (-0.114572 * rgb.r - 0.385428 * rgb.g + 0.5 * rgb.b);
  float cr = 128.0 / 255.0 + (224.0 / 255.0) * (0.5 * rgb.r - 0.454153 * rgb.g - 0.045847 * rgb.b);
  return vec3(
    clamp(y, 16.0 / 255.0, 235.0 / 255.0),
    clamp(cb, 16.0 / 255.0, 240.0 / 255.0),
    clamp(cr, 16.0 / 255.0, 240.0 / 255.0)
  );
}

void main() {
  ivec2 outPx = ivec2(floor(gl_FragCoord.xy));
  float W = u_srcSize.x;
  float H = u_srcSize.y;
  int intH = int(round(H));

  if (outPx.y < intH) {
    float texV = 1.0 - (float(outPx.y) + 0.5) / H;
    float baseX = 4.0 * float(outPx.x);
    vec3 rgb0 = clamp(texture(u_input, vec2((baseX + 0.5) / W, texV)).rgb, 0.0, 1.0);
    vec3 rgb1 = clamp(texture(u_input, vec2((baseX + 1.5) / W, texV)).rgb, 0.0, 1.0);
    vec3 rgb2 = clamp(texture(u_input, vec2((baseX + 2.5) / W, texV)).rgb, 0.0, 1.0);
    vec3 rgb3 = clamp(texture(u_input, vec2((baseX + 3.5) / W, texV)).rgb, 0.0, 1.0);
    fragColor = vec4(
      rgbToYCbCr709Tv(rgb0).x,
      rgbToYCbCr709Tv(rgb1).x,
      rgbToYCbCr709Tv(rgb2).x,
      rgbToYCbCr709Tv(rgb3).x
    );
  } else {
    int uvRow = outPx.y - intH;
    float texV = 1.0 - (2.0 * float(uvRow) + 1.0) / H;
    float baseX = 4.0 * float(outPx.x);
    vec3 rgb0 = clamp(texture(u_input, vec2((baseX + 1.0) / W, texV)).rgb, 0.0, 1.0);
    vec3 rgb1 = clamp(texture(u_input, vec2((baseX + 3.0) / W, texV)).rgb, 0.0, 1.0);
    vec3 yuv0 = rgbToYCbCr709Tv(rgb0);
    vec3 yuv1 = rgbToYCbCr709Tv(rgb1);
    fragColor = vec4(yuv0.y, yuv0.z, yuv1.y, yuv1.z);
  }
}`;

/** Separable 1D Gaussian blur pass (used for item.filters.blur, backgroundFill, and layerShadow). */
export const SEPARABLE_BLUR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_direction; // (1,0) or (0,1)
uniform vec2 u_resolution;
uniform float u_radius; // pixel blur radius
in vec2 v_texCoord;
out vec4 fragColor;
void main() {
  float r = clamp(u_radius, 0.0, 120.0);
  if (r <= 0.25) {
    fragColor = texture(u_input, v_texCoord);
    return;
  }
  float sigma = max(r * 0.5, 0.5);
  vec2 stepUv = u_direction / max(u_resolution, vec2(1.0));
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  const int MAX_TAPS = 16;
  float stepPx = max(1.0, r / float(MAX_TAPS));
  for (int i = -MAX_TAPS; i <= MAX_TAPS; i++) {
    float off = float(i) * stepPx;
    float w = exp(-(off * off) / (2.0 * sigma * sigma));
    vec2 uv = clamp(v_texCoord + stepUv * off, vec2(0.0), vec2(1.0));
    sum += texture(u_input, uv) * w;
    wsum += w;
  }
  fragColor = sum / max(wsum, 1e-5);
}`;

/**
 * Per-clip filters (brightness, contrast, saturate), FlexCrop, borderRadius,
 * and imageStyling (archivalCard grayscale/sepia/border/tilt, singleSideFade, edgeFade).
 * Input & output are premultiplied RGBA in GL bottom-up UV coordinates.
 */
export const LAYER_FILTERS_STYLING_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform float u_brightness;
uniform float u_contrast;
uniform float u_saturate;
uniform vec4 u_crop; // left, top, right, bottom in [0..1]
uniform float u_borderRadius; // pixels
// imageStyling
uniform float u_singleSideFade; // 0..80 (%)
uniform int u_fadeSide; // 0=bottom, 1=top, 2=left, 3=right
uniform float u_edgeFade; // 0..40 (%)
uniform int u_archivalCard;
uniform float u_archivalTiltRad;
uniform float u_archivalBw; // 0..100
uniform int u_archivalBorder; // 0=none, 1=thin-paper, 2=dark-line
in vec2 v_texCoord;
out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  // Top-down normalized coords: y=0 at top, y=1 at bottom
  vec2 tdUv = vec2(v_texCoord.x, 1.0 - v_texCoord.y);
  vec2 sampleGlUv = v_texCoord;
  float borderFactor = 0.0;
  vec4 borderColor = vec4(0.0);

  if (u_archivalCard == 1) {
    // Rotate + scale(0.92) around center
    vec2 px = (tdUv - 0.5) * u_resolution;
    float cs = cos(-u_archivalTiltRad);
    float sn = sin(-u_archivalTiltRad);
    vec2 rotPx = vec2(px.x * cs - px.y * sn, px.x * sn + px.y * cs) / 0.92;
    vec2 localTd = rotPx / u_resolution + 0.5;
    if (localTd.x < 0.0 || localTd.x > 1.0 || localTd.y < 0.0 || localTd.y > 1.0) {
      fragColor = vec4(0.0);
      return;
    }
    tdUv = localTd;
    sampleGlUv = vec2(tdUv.x, 1.0 - tdUv.y);
    if (u_archivalBorder > 0) {
      vec2 edgePx = min(tdUv * u_resolution, (1.0 - tdUv) * u_resolution);
      float minEdge = min(edgePx.x, edgePx.y);
      if (minEdge < 2.0) {
        borderFactor = 1.0;
        borderColor = u_archivalBorder == 1
          ? vec4(244.0/255.0, 236.0/255.0, 218.0/255.0, 0.85)
          : vec4(28.0/255.0, 24.0/255.0, 22.0/255.0, 0.65);
      }
    }
  }

  // FlexCrop check in top-down normalized coordinates
  if (tdUv.x < u_crop.x || tdUv.x > 1.0 - u_crop.z || tdUv.y < u_crop.y || tdUv.y > 1.0 - u_crop.w) {
    fragColor = vec4(0.0);
    return;
  }

  vec4 c = texture(u_input, sampleGlUv);
  float alpha = c.a;
  vec3 rgb = alpha > 1e-4 ? c.rgb / alpha : vec3(0.0);

  // CSS-equivalent brightness, contrast, saturate
  rgb *= u_brightness;
  rgb = (rgb - 0.5) * u_contrast + 0.5;
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(luma), rgb, u_saturate);
  rgb = clamp(rgb, 0.0, 1.0);

  // Archival B&W + slight sepia/contrast
  if (u_archivalCard == 1 && u_archivalBw > 0.0) {
    float ratio = clamp(u_archivalBw / 100.0, 0.0, 1.0);
    float g = dot(rgb, vec3(0.299, 0.587, 0.114));
    vec3 bw = mix(rgb, vec3(g), ratio);
    float ac = 1.0 + 0.22 * ratio;
    bw = clamp((bw - 0.5) * ac + 0.5, 0.0, 1.0);
    float sepAmt = 0.08 * ratio;
    vec3 sep = vec3(
      clamp(bw.r * 0.393 + bw.g * 0.769 + bw.b * 0.189, 0.0, 1.0),
      clamp(bw.r * 0.349 + bw.g * 0.686 + bw.b * 0.168, 0.0, 1.0),
      clamp(bw.r * 0.272 + bw.g * 0.534 + bw.b * 0.131, 0.0, 1.0)
    );
    rgb = mix(bw, sep, sepAmt);
  }

  // Border blend for archivalCard
  if (borderFactor > 0.0) {
    rgb = mix(rgb, borderColor.rgb, borderColor.a);
    alpha = max(alpha, borderColor.a);
  }

  // borderRadius clip
  if (u_borderRadius > 0.25) {
    vec2 halfRes = u_resolution * 0.5;
    float r = min(u_borderRadius, min(halfRes.x, halfRes.y));
    float dist = sdRoundedBox(tdUv * u_resolution - halfRes, halfRes, r);
    alpha *= smoothstep(0.75, -0.75, dist);
  }

  // singleSideFade / bottomFade (0=bottom, 1=top, 2=left, 3=right)
  if (u_singleSideFade > 0.0) {
    float solidStop = max(0.0, 1.0 - u_singleSideFade / 100.0);
    float coord = u_fadeSide == 0 ? tdUv.y
      : u_fadeSide == 1 ? (1.0 - tdUv.y)
      : u_fadeSide == 2 ? (1.0 - tdUv.x)
      : tdUv.x;
    if (coord > solidStop) {
      alpha *= clamp((1.0 - coord) / max(1.0 - solidStop, 1e-4), 0.0, 1.0);
    }
  }

  // edgeFade (inset fade on all 4 edges)
  if (u_edgeFade > 0.0) {
    float e = clamp(u_edgeFade / 100.0, 0.001, 0.45);
    float fx = min(clamp(tdUv.x / e, 0.0, 1.0), clamp((1.0 - tdUv.x) / e, 0.0, 1.0));
    float fy = min(clamp(tdUv.y / e, 0.0, 1.0), clamp((1.0 - tdUv.y) / e, 0.0, 1.0));
    alpha *= fx * fy;
  }

  fragColor = vec4(rgb * alpha, alpha);
}`;

/**
 * Unified 5-type mask shader (0=rectangle, 1=ellipse, 2=circle, 3=polygon, 4=image).
 * Coordinates use top-down normalized mask space (x, y, width, height) matching ClipMaskSurface.tsx.
 */
export const LAYER_MASK_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform sampler2D u_maskTex;
uniform vec2 u_resolution;
uniform int u_maskType; // 0=rect, 1=ellipse, 2=circle, 3=polygon, 4=image
uniform vec4 u_box; // x, y, width, height in [0..1] top-down
uniform float u_featherPx;
uniform float u_cornerRadiusPx;
uniform int u_invert;
uniform int u_maskChannel; // 0=luminance, 1=alpha
uniform int u_polyCount;
uniform vec2 u_polyPts[16];
in vec2 v_texCoord;
out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdPolygonPx(vec2 p) {
  float d = 1e9;
  bool inside = false;
  int n = min(u_polyCount, 16);
  for (int i = 0; i < 16; i++) {
    if (i >= n) break;
    int j = (i + 1) >= n ? 0 : (i + 1);
    vec2 a = u_polyPts[i] * u_resolution;
    vec2 b = u_polyPts[j] * u_resolution;
    d = min(d, sdSegment(p, a, b));
    if (((a.y > p.y) != (b.y > p.y)) &&
        (p.x < (b.x - a.x) * (p.y - a.y) / ((b.y - a.y) == 0.0 ? 1e-6 : (b.y - a.y)) + a.x)) {
      inside = !inside;
    }
  }
  float signedD = inside ? -d : d;
  return signedD - u_cornerRadiusPx * 0.25;
}

void main() {
  vec4 c = texture(u_input, v_texCoord);
  vec2 tdUv = vec2(v_texCoord.x, 1.0 - v_texCoord.y);
  vec2 px = tdUv * u_resolution;
  vec2 boxPos = u_box.xy * u_resolution;
  vec2 boxSize = max(u_box.zw * u_resolution, vec2(1.0));
  vec2 center = boxPos + boxSize * 0.5;
  float mask = 1.0;

  if (u_maskType == 4) {
    // image matte
    vec2 mUv = (tdUv - u_box.xy) / max(u_box.zw, vec2(1e-4));
    if (mUv.x < 0.0 || mUv.x > 1.0 || mUv.y < 0.0 || mUv.y > 1.0) {
      mask = 0.0;
    } else {
      vec4 mc = texture(u_maskTex, vec2(mUv.x, 1.0 - mUv.y));
      if (u_maskChannel == 1) {
        mask = mc.a;
      } else {
        float lum = dot(mc.rgb, vec3(0.2126, 0.7152, 0.0722));
        mask = lum * mc.a + (1.0 - mc.a) * 0.0;
      }
      if (u_featherPx > 0.5) {
        vec2 edgeDist = min(mUv * boxSize, (1.0 - mUv) * boxSize);
        mask *= smoothstep(0.0, u_featherPx, min(edgeDist.x, edgeDist.y));
      }
    }
  } else {
    float dist = 0.0;
    if (u_maskType == 0) {
      vec2 b = boxSize * 0.5;
      float r = min(u_cornerRadiusPx, min(b.x, b.y));
      dist = sdRoundedBox(px - center, b, r);
    } else if (u_maskType == 2) {
      float radius = max(0.5, min(boxSize.x, boxSize.y) * 0.5);
      dist = length(px - center) - radius;
    } else if (u_maskType == 3 && u_polyCount >= 3) {
      dist = sdPolygonPx(px);
    } else {
      // ellipse approximation in pixel space
      vec2 rad = max(boxSize * 0.5, vec2(0.5));
      vec2 q = (px - center) / rad;
      float k0 = length(q);
      float k1 = length(q / rad);
      dist = k0 * (k0 - 1.0) / max(k1, 1e-5);
    }
    float f = max(u_featherPx, 1.0);
    mask = smoothstep(f * 0.5, -f * 0.5, dist);
  }

  if (u_invert == 1) {
    mask = 1.0 - mask;
  }
  fragColor = vec4(c.rgb * mask, c.a * mask);
}`;

/**
 * Layer outline (solid or torn-paper) + drop shadow pass.
 * Samples u_input alpha silhouette and draws shadow + outline behind source.
 */
export const LAYER_OUTLINE_SHADOW_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform int u_outlineEnabled;
uniform int u_outlineTorn;
uniform float u_outlineWidth;
uniform vec4 u_outlineColor; // straight RGB + A
uniform int u_shadowEnabled;
uniform vec2 u_shadowOffset; // pixels (top-down +x, +y)
uniform float u_shadowBlur;
uniform vec4 u_shadowColor; // straight RGB + A
in vec2 v_texCoord;
out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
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
  vec4 src = texture(u_input, v_texCoord);
  vec2 pxSize = 1.0 / max(u_resolution, vec2(1.0));

  vec4 under = vec4(0.0);

  // 1. Shadow behind outline & source
  if (u_shadowEnabled == 1 && u_shadowColor.a > 0.001) {
    // GL v is bottom-up, top-down +y means sampling from v + shadowOffset.y
    vec2 shadowBaseUv = v_texCoord + vec2(-u_shadowOffset.x, u_shadowOffset.y) * pxSize;
    float sAlpha = 0.0;
    float sBlur = max(u_shadowBlur, 0.0);
    if (sBlur <= 0.5) {
      if (shadowBaseUv.x >= 0.0 && shadowBaseUv.x <= 1.0 && shadowBaseUv.y >= 0.0 && shadowBaseUv.y <= 1.0) {
        sAlpha = texture(u_input, shadowBaseUv).a;
      }
    } else {
      float wsum = 0.0;
      float r = min(sBlur, 64.0);
      for (int i = 0; i < 16; i++) {
        float fi = float(i);
        float rad = sqrt(fi + 0.5) / 4.0 * r;
        float theta = fi * 2.39996323;
        vec2 off = vec2(cos(theta), sin(theta)) * rad * pxSize;
        vec2 suv = shadowBaseUv + off;
        float w = exp(-(rad * rad) / max(2.0 * (r * 0.45) * (r * 0.45), 1.0));
        float a = (suv.x >= 0.0 && suv.x <= 1.0 && suv.y >= 0.0 && suv.y <= 1.0)
          ? texture(u_input, suv).a
          : 0.0;
        sAlpha += a * w;
        wsum += w;
      }
      sAlpha /= max(wsum, 1e-4);
    }
    float sa = clamp(sAlpha * u_shadowColor.a, 0.0, 1.0);
    under = vec4(u_shadowColor.rgb * sa, sa);
  }

  // 2. Outline behind source (over shadow)
  if (u_outlineEnabled == 1 && u_outlineColor.a > 0.001) {
    float ow = max(u_outlineWidth, 1.0);
    vec2 sampleUv = v_texCoord;
    if (u_outlineTorn == 1) {
      vec2 nUv = v_texCoord * (u_resolution * 0.035);
      vec2 disp = vec2(noise2(nUv) - 0.5, noise2(nUv + vec2(17.3, 9.1)) - 0.5) * max(4.0, ow * 0.65) * pxSize;
      sampleUv += disp;
    }
    float maxA = 0.0;
    for (int i = 0; i < 16; i++) {
      float ang = float(i) * (6.2831853 / 16.0);
      vec2 off = vec2(cos(ang), sin(ang)) * ow * pxSize;
      vec2 ouv = sampleUv + off;
      if (ouv.x >= 0.0 && ouv.x <= 1.0 && ouv.y >= 0.0 && ouv.y <= 1.0) {
        maxA = max(maxA, texture(u_input, ouv).a);
      }
    }
    if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
      maxA = max(maxA, texture(u_input, sampleUv).a);
    }
    float oa = clamp(maxA * u_outlineColor.a, 0.0, 1.0);
    vec4 outLayer = vec4(u_outlineColor.rgb * oa, oa);
    under = outLayer + under * (1.0 - outLayer.a);
  }

  // Source-over onto under (both premultiplied)
  fragColor = src + under * (1.0 - src.a);
}`;

export const BLEND_MODE_INDEX: Record<ClipBlendMode, number> = {
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  'soft-light': 4,
  'hard-light': 5,
  darken: 6,
  lighten: 7,
  'color-dodge': 8,
  'color-burn': 9,
  difference: 10,
  luminosity: 11,
};

/**
 * Full 12-mode W3C Compositing & Blending shader.
 * Both u_dst and u_src are premultiplied RGBA; outputs premultiplied RGBA.
 */
export const BLEND_COMPOSITE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_dst;
uniform sampler2D u_src;
uniform int u_mode;
in vec2 v_texCoord;
out vec4 fragColor;

float lum(vec3 c) {
  return dot(c, vec3(0.3, 0.59, 0.11));
}

vec3 clipColor(vec3 c) {
  float l = lum(c);
  float n = min(c.r, min(c.g, c.b));
  float x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + ((c - l) * l) / max(l - n, 1e-5);
  if (x > 1.0) c = l + ((c - l) * (1.0 - l)) / max(x - l, 1e-5);
  return clamp(c, 0.0, 1.0);
}

vec3 setLum(vec3 c, float l) {
  float d = l - lum(c);
  return clipColor(c + d);
}

float softLightCh(float b, float s) {
  if (s <= 0.5) {
    return b - (1.0 - 2.0 * s) * b * (1.0 - b);
  }
  float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(max(b, 0.0));
  return b + (2.0 * s - 1.0) * (d - b);
}

float colorDodgeCh(float b, float s) {
  if (b <= 0.0) return 0.0;
  if (s >= 1.0) return 1.0;
  return min(1.0, b / max(1.0 - s, 1e-5));
}

float colorBurnCh(float b, float s) {
  if (b >= 1.0) return 1.0;
  if (s <= 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - b) / max(s, 1e-5));
}

vec3 blendRgb(vec3 b, vec3 s) {
  if (u_mode == 1) return b * s; // multiply
  if (u_mode == 2) return b + s - b * s; // screen
  if (u_mode == 3) { // overlay = hard-light(s, b)
    return vec3(
      b.r <= 0.5 ? 2.0 * b.r * s.r : 1.0 - 2.0 * (1.0 - b.r) * (1.0 - s.r),
      b.g <= 0.5 ? 2.0 * b.g * s.g : 1.0 - 2.0 * (1.0 - b.g) * (1.0 - s.g),
      b.b <= 0.5 ? 2.0 * b.b * s.b : 1.0 - 2.0 * (1.0 - b.b) * (1.0 - s.b)
    );
  }
  if (u_mode == 4) return vec3(softLightCh(b.r, s.r), softLightCh(b.g, s.g), softLightCh(b.b, s.b)); // soft-light
  if (u_mode == 5) { // hard-light
    return vec3(
      s.r <= 0.5 ? 2.0 * b.r * s.r : 1.0 - 2.0 * (1.0 - b.r) * (1.0 - s.r),
      s.g <= 0.5 ? 2.0 * b.g * s.g : 1.0 - 2.0 * (1.0 - b.g) * (1.0 - s.g),
      s.b <= 0.5 ? 2.0 * b.b * s.b : 1.0 - 2.0 * (1.0 - b.b) * (1.0 - s.b)
    );
  }
  if (u_mode == 6) return min(b, s); // darken
  if (u_mode == 7) return max(b, s); // lighten
  if (u_mode == 8) return vec3(colorDodgeCh(b.r, s.r), colorDodgeCh(b.g, s.g), colorDodgeCh(b.b, s.b)); // color-dodge
  if (u_mode == 9) return vec3(colorBurnCh(b.r, s.r), colorBurnCh(b.g, s.g), colorBurnCh(b.b, s.b)); // color-burn
  if (u_mode == 10) return abs(b - s); // difference
  if (u_mode == 11) return setLum(b, lum(s)); // luminosity
  return s;
}

void main() {
  vec4 dst = texture(u_dst, v_texCoord);
  vec4 src = texture(u_src, v_texCoord);
  if (src.a <= 0.0001) {
    fragColor = dst;
    return;
  }
  if (u_mode == 0) {
    fragColor = src + dst * (1.0 - src.a);
    return;
  }
  vec3 Cb = dst.a > 1e-4 ? clamp(dst.rgb / dst.a, 0.0, 1.0) : vec3(0.0);
  vec3 Cs = clamp(src.rgb / src.a, 0.0, 1.0);
  vec3 B = blendRgb(Cb, Cs);
  // Porter-Duff non-separable / separable formula in premultiplied space:
  // Co = as*(1-ab)*Cs + ab*(1-as)*Cb + as*ab*B
  vec3 outRgb = src.rgb * (1.0 - dst.a) + dst.rgb * (1.0 - src.a) + (src.a * dst.a) * B;
  float outA = src.a + dst.a * (1.0 - src.a);
  fragColor = vec4(clamp(outRgb, 0.0, 1.0), clamp(outA, 0.0, 1.0));
}`;

/** Composition-level mosaic barrier region (rectangle or ellipse). */
export const MOSAIC_REGION_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_input;
uniform vec2 u_resolution;
uniform int u_shape; // 0 = rectangle, 1 = ellipse
uniform vec2 u_center; // top-down [0..1]
uniform vec2 u_size;   // normalized width, height
uniform float u_blockSize;
uniform float u_featherPx;
uniform float u_opacity;
in vec2 v_texCoord;
out vec4 fragColor;

void main() {
  vec4 orig = texture(u_input, v_texCoord);
  vec2 tdUv = vec2(v_texCoord.x, 1.0 - v_texCoord.y);
  vec2 px = tdUv * u_resolution;
  vec2 centerPx = u_center * u_resolution;
  vec2 halfPx = max(u_size * u_resolution * 0.5, vec2(1.0));

  float dist = 0.0;
  if (u_shape == 1) {
    vec2 q = (px - centerPx) / halfPx;
    float k0 = length(q);
    float k1 = length(q / halfPx);
    dist = k0 * (k0 - 1.0) / max(k1, 1e-5);
  } else {
    vec2 d = abs(px - centerPx) - halfPx;
    dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  }

  float f = max(u_featherPx, 0.01);
  float mask = (1.0 - smoothstep(-f, 0.0, dist)) * clamp(u_opacity, 0.0, 1.0);
  if (mask <= 0.001) {
    fragColor = orig;
    return;
  }
  float b = max(u_blockSize, 1.0);
  vec2 blockTdUv = (floor(px / b) + 0.5) * b / u_resolution;
  vec2 blockGlUv = clamp(vec2(blockTdUv.x, 1.0 - blockTdUv.y), vec2(0.0), vec2(1.0));
  vec4 pix = texture(u_input, blockGlUv);
  fragColor = mix(orig, pix, mask);
}`;
