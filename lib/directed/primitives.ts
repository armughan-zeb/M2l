/**
 * @vidzeo/directed-primitives (local source equivalent)
 *
 * Pure, deterministic math / geometry / scale helpers for bespoke
 * directed-editing hero scenes. This module intentionally contains NO
 * templates, cards, layouts, colors, copy, or scene opinions: a generated
 * component composes these primitives into a structure of its own, which
 * is the point — shared math must never become a shared look.
 *
 * No imports, no randomness, no clock, no DOM. Every function is pure:
 * same input, same output, on every worker and every frame.
 */

export type Vec2 = { x: number; y: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type Easing = (t: number) => number;

const finite = (v: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6 + 0; // +0 normalizes -0

/** Clamp `value` into [min, max]. Reversed bounds are tolerated. */
export function clamp(value: number, min: number, max: number): number {
  const lo = Math.min(finite(min, 0), finite(max, 0));
  const hi = Math.max(finite(min, 0), finite(max, 0));
  const v = finite(value, lo);
  return v < lo ? lo : v > hi ? hi : v;
}

/** Cubic ease-out: fast start, long settle. Input is clamped to [0, 1]. */
export function easeOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
}

/** Quadratic ease in-out. Input is clamped to [0, 1]. */
export function easeInOutQuad(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

/**
 * Piecewise-linear interpolation with clamped ends (Remotion-style, but
 * dependency-free). `input` must be strictly increasing; values outside
 * the range pin to the nearest output instead of extrapolating. An
 * optional easing is applied to each segment's local progress.
 */
export function interpolateClamped(
  value: number,
  input: readonly number[],
  output: readonly number[],
  easing?: Easing,
): number {
  if (!input.length || input.length !== output.length) {
    throw new Error('interpolateClamped: input/output ranges must be equal and non-empty');
  }
  if (input.length === 1) return output[0]!;
  const v = finite(value, input[0]!);
  if (v <= input[0]!) return output[0]!;
  const last = input.length - 1;
  if (v >= input[last]!) return output[last]!;
  for (let i = 1; i <= last; i += 1) {
    if (v <= input[i]!) {
      const span = input[i]! - input[i - 1]!;
      if (!(span > 0)) throw new Error('interpolateClamped: input range must be strictly increasing');
      let t = (v - input[i - 1]!) / span;
      if (easing) t = clamp(easing(t), 0, 1);
      return output[i - 1]! + (output[i]! - output[i - 1]!) * t;
    }
  }
  return output[last]!;
}

export type MeasureTextOptions = {
  fontSize: number;
  maxWidth?: number;
  /** Unitless multiplier of fontSize. Default 1.2. */
  lineHeight?: number;
  /** 100..900; heavier weights measure slightly wider. Default 400. */
  fontWeight?: number;
  letterSpacing?: number;
};

export type TextBox = {
  width: number;
  height: number;
  lines: string[];
  lineWidths: number[];
  lineHeight: number;
  fontSize: number;
};

/**
 * Deterministic approximate text measurement (no canvas, no font files).
 * Character advance widths are class-based fractions of fontSize, tuned
 * to a typical grotesque sans; expect roughly ±8% vs a real renderer.
 * Good enough to size a mask / reserve space / pick a font size before
 * render, identical on every machine. Wraps on word boundaries when
 * maxWidth is given; a single over-wide word is hard-split.
 */
export function measureTextBox(text: string, options: MeasureTextOptions): TextBox {
  const fontSize = Math.max(1, finite(options?.fontSize, 16));
  const lineHeight = fontSize * Math.max(0.5, finite(options?.lineHeight, 1.2));
  const weight = clamp(finite(options?.fontWeight, 400), 100, 900);
  const weightFactor = 1 + ((weight - 400) / 500) * 0.06;
  const letterSpacing = finite(options?.letterSpacing, 0);
  const maxWidth = options?.maxWidth && options.maxWidth > 0 ? options.maxWidth : Infinity;

  const charWidth = (ch: string): number => {
    let f: number;
    if (ch === ' ') f = 0.28;
    else if ("ilj.,:;'!|".includes(ch)) f = 0.3;
    else if ('ftr()[]{}-'.includes(ch)) f = 0.38;
    else if ('mwMW'.includes(ch)) f = 0.92;
    else if (ch >= 'A' && ch <= 'Z') f = 0.7;
    else if (ch >= '0' && ch <= '9') f = 0.56;
    else if ('—–'.includes(ch)) f = 0.8;
    else f = 0.52;
    return f * fontSize * weightFactor + letterSpacing;
  };
  const widthOf = (s: string): number => {
    let w = 0;
    for (const ch of s) w += charWidth(ch);
    return s.length ? w - letterSpacing : 0;
  };

  const lines: string[] = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push('');
      continue;
    }
    let line = '';
    const pushWord = (word: string): void => {
      // Hard-split a word that alone exceeds maxWidth.
      let rest = word;
      while (widthOf(rest) > maxWidth && rest.length > 1) {
        let n = 1;
        while (n < rest.length && widthOf(rest.slice(0, n + 1)) <= maxWidth) n += 1;
        lines.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    };
    for (const word of words) {
      if (!line) pushWord(word);
      else if (widthOf(`${line} ${word}`) <= maxWidth) line = `${line} ${word}`;
      else {
        lines.push(line);
        line = '';
        pushWord(word);
      }
    }
    if (line) lines.push(line);
  }
  if (!lines.length) lines.push('');
  const lineWidths = lines.map((l) => round6(widthOf(l)));
  return {
    width: round6(Math.max(0, ...lineWidths)),
    height: round6(lineHeight * lines.length),
    lines,
    lineWidths,
    lineHeight: round6(lineHeight),
    fontSize,
  };
}

export type MaskShape = {
  type: 'rect' | 'polygon';
  /** SVG path data for the mask outline. */
  path: string;
  /** CSS clip-path value. */
  clipPath: string;
  bounds: Rect;
  points: Vec2[];
};

const fmt = (v: number): string => String(round6(v));

function pointsToPath(points: Vec2[]): string {
  if (!points.length) return '';
  return `M ${points.map((p) => `${fmt(p.x)} ${fmt(p.y)}`).join(' L ')} Z`;
}

function boundsOf(points: Vec2[]): Rect {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Rectangular mask (optionally rounded) as SVG path + CSS clip-path.
 * Geometry only — what shows through it is the scene's business.
 */
export function rectMask(rect: Rect & { radius?: number }): MaskShape {
  const x = finite(rect?.x, 0);
  const y = finite(rect?.y, 0);
  const width = Math.max(0, finite(rect?.width, 0));
  const height = Math.max(0, finite(rect?.height, 0));
  const r = clamp(finite(rect?.radius, 0), 0, Math.min(width, height) / 2);
  const points: Vec2[] = [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
  const path =
    r > 0
      ? [
          `M ${fmt(x + r)} ${fmt(y)}`,
          `L ${fmt(x + width - r)} ${fmt(y)} A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + width)} ${fmt(y + r)}`,
          `L ${fmt(x + width)} ${fmt(y + height - r)} A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + width - r)} ${fmt(y + height)}`,
          `L ${fmt(x + r)} ${fmt(y + height)} A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x)} ${fmt(y + height - r)}`,
          `L ${fmt(x)} ${fmt(y + r)} A ${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + r)} ${fmt(y)} Z`,
        ].join(' ')
      : pointsToPath(points);
  return {
    type: 'rect',
    path,
    clipPath: `path('${path}')`,
    bounds: { x, y, width, height },
    points,
  };
}

/** Polygonal mask from ordered points, as SVG path + CSS clip-path. */
export function polygonMask(points: readonly Vec2[]): MaskShape {
  const pts = (points ?? [])
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
    .map((p) => ({ x: p.x, y: p.y }));
  if (pts.length < 3) throw new Error('polygonMask: at least 3 finite points are required');
  return {
    type: 'polygon',
    path: pointsToPath(pts),
    clipPath: `polygon(${pts.map((p) => `${fmt(p.x)}px ${fmt(p.y)}px`).join(', ')})`,
    bounds: boundsOf(pts),
    points: pts,
  };
}

export type CropFrameInput = {
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  /** Focal point in source space, 0..1. Default center (0.5, 0.5). */
  focusX?: number;
  focusY?: number;
  /** Extra zoom beyond cover-fit. Default 1. */
  zoom?: number;
};

export type CropFrame = Rect & {
  /** Scale that maps the crop rect onto the target box. */
  scale: number;
  /** CSS object-position equivalent, percent. */
  objectPosition: string;
};

/**
 * Cover-fit crop rectangle inside a source image/video for a target box,
 * centered on a focal point and clamped so it never leaves the source.
 */
export function computeCropFrame(input: CropFrameInput): CropFrame {
  const sw = Math.max(1, finite(input?.sourceWidth, 1));
  const sh = Math.max(1, finite(input?.sourceHeight, 1));
  const tw = Math.max(1, finite(input?.targetWidth, 1));
  const th = Math.max(1, finite(input?.targetHeight, 1));
  const zoom = Math.max(0.01, finite(input?.zoom, 1));
  const targetAspect = tw / th;
  let width = sw;
  let height = sw / targetAspect;
  if (height > sh) {
    height = sh;
    width = sh * targetAspect;
  }
  width /= zoom;
  height /= zoom;
  const fx = clamp(finite(input?.focusX, 0.5), 0, 1) * sw;
  const fy = clamp(finite(input?.focusY, 0.5), 0, 1) * sh;
  const x = clamp(fx - width / 2, 0, Math.max(0, sw - width));
  const y = clamp(fy - height / 2, 0, Math.max(0, sh - height));
  const pct = (pos: number, size: number, total: number): number =>
    total - size <= 0 ? 50 : round6((pos / (total - size)) * 100);
  return {
    x: round6(x),
    y: round6(y),
    width: round6(width),
    height: round6(height),
    scale: round6(tw / width),
    objectPosition: `${pct(x, width, sw)}% ${pct(y, height, sh)}%`,
  };
}

export type CameraInput = {
  /** Pan offset in output pixels. */
  x?: number;
  y?: number;
  scale?: number;
  /** Rotation in degrees. */
  rotation?: number;
  /** Pivot the scale/rotation acts around. Default origin (0, 0). */
  centerX?: number;
  centerY?: number;
};

export type CameraMatrix = {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  /** CSS/SVG `matrix(a, b, c, d, e, f)` string. */
  transform: string;
};

/**
 * 2D camera transform: translate(pan) · translate(center) · rotate ·
 * scale · translate(-center), as an affine matrix. Apply as a CSS
 * transform with transform-origin `0 0`, or as an SVG transform.
 */
export function cameraMatrix(input: CameraInput = {}): CameraMatrix {
  const panX = finite(input.x, 0);
  const panY = finite(input.y, 0);
  const scale = finite(input.scale, 1);
  const rad = (finite(input.rotation, 0) * Math.PI) / 180;
  const cx = finite(input.centerX, 0);
  const cy = finite(input.centerY, 0);
  const cos = Math.cos(rad) * scale;
  const sin = Math.sin(rad) * scale;
  const a = cos;
  const b = sin;
  const c = -sin;
  const d = cos;
  const e = panX + cx - (a * cx + c * cy);
  const f = panY + cy - (b * cx + d * cy);
  const m = { a: round6(a), b: round6(b), c: round6(c), d: round6(d), e: round6(e), f: round6(f) };
  return { ...m, transform: `matrix(${m.a}, ${m.b}, ${m.c}, ${m.d}, ${m.e}, ${m.f})` };
}

export type PathDash = {
  strokeDasharray: string;
  strokeDashoffset: number;
  visibleLength: number;
  hiddenLength: number;
};

/**
 * Stroke-dash values to reveal `progress` (0..1) of a path of known
 * length — line-drawing, route tracing, progress rings. With `gap`,
 * the dash pattern becomes repeating dash/gap segments instead.
 */
export function pathLengthDash(
  pathLength: number,
  progress: number,
  options: { gap?: number } = {},
): PathDash {
  const length = Math.max(0, finite(pathLength, 0));
  const p = clamp(progress, 0, 1);
  const visible = length * p;
  const gap = Math.max(0, finite(options?.gap, 0));
  if (gap > 0) {
    return {
      strokeDasharray: `${fmt(visible)} ${fmt(gap)}`,
      strokeDashoffset: 0,
      visibleLength: round6(visible),
      hiddenLength: round6(length - visible),
    };
  }
  return {
    strokeDasharray: `${fmt(length)} ${fmt(length)}`,
    strokeDashoffset: round6(length - visible),
    visibleLength: round6(visible),
    hiddenLength: round6(length - visible),
  };
}

export type LinearScale = {
  (value: number): number;
  invert: (value: number) => number;
  domain: [number, number];
  range: [number, number];
  ticks: (count?: number) => number[];
};

/** Linear scale domain→range. Clamps by default; pass {clamp:false} to extrapolate. */
export function linearScale(
  domain: readonly [number, number],
  range: readonly [number, number],
  options: { clamp?: boolean } = {},
): LinearScale {
  const d0 = finite(domain?.[0], 0);
  const d1 = finite(domain?.[1], 1);
  const r0 = finite(range?.[0], 0);
  const r1 = finite(range?.[1], 1);
  const shouldClamp = options?.clamp !== false;
  const scale = ((value: number): number => {
    const t = d1 === d0 ? 0 : (finite(value, d0) - d0) / (d1 - d0);
    const tt = shouldClamp ? clamp(t, 0, 1) : t;
    return r0 + tt * (r1 - r0);
  }) as LinearScale;
  scale.invert = (value: number): number => {
    const t = r1 === r0 ? 0 : (finite(value, r0) - r0) / (r1 - r0);
    const tt = shouldClamp ? clamp(t, 0, 1) : t;
    return d0 + tt * (d1 - d0);
  };
  scale.domain = [d0, d1];
  scale.range = [r0, r1];
  scale.ticks = (count = 5): number[] => {
    const n = Math.max(2, Math.floor(finite(count, 5)));
    return Array.from({ length: n }, (_, i) => round6(d0 + ((d1 - d0) * i) / (n - 1)));
  };
  return scale;
}

export type BandScale = {
  (category: string): number;
  bandwidth: number;
  step: number;
  domain: string[];
  range: [number, number];
};

/**
 * Band scale for categorical axes: each category gets an equal band in
 * the range. `padding` (0..1) is the fraction of each step left empty.
 * Unknown categories map to the range start (check domain membership).
 */
export function bandScale(
  domain: readonly string[],
  range: readonly [number, number],
  options: { padding?: number } = {},
): BandScale {
  const cats = [...(domain ?? [])];
  const r0 = finite(range?.[0], 0);
  const r1 = finite(range?.[1], 1);
  const padding = clamp(finite(options?.padding, 0), 0, 0.95);
  const step = cats.length ? (r1 - r0) / cats.length : 0;
  const bandwidth = Math.abs(step) * (1 - padding);
  const index = new Map(cats.map((c, i) => [c, i]));
  const scale = ((category: string): number => {
    const i = index.get(category);
    if (i === undefined) return r0;
    return r0 + i * step + (step - Math.sign(step || 1) * bandwidth) / 2;
  }) as BandScale;
  scale.bandwidth = round6(bandwidth);
  scale.step = round6(step);
  scale.domain = cats;
  scale.range = [r0, r1];
  return scale;
}

export type MercatorOptions = {
  /** Output box; without it, normalized 0..1 world coordinates. */
  width?: number;
  height?: number;
  /** Center the projection on this lon/lat (degrees). */
  centerLon?: number;
  centerLat?: number;
  /** Pixels per radian when width/height given. Default: fit world width. */
  scale?: number;
};

/**
 * Web-Mercator projection of lon/lat (degrees). Latitude is clamped to
 * the Mercator limit (±85.0511°). Without width/height returns
 * normalized world coordinates in [0, 1]²; with them, pixel coords,
 * optionally centered/scaled for a regional map.
 */
export function mercatorProject(lon: number, lat: number, options: MercatorOptions = {}): Vec2 {
  const MAX_LAT = 85.05112878;
  const project = (lo: number, la: number): Vec2 => {
    const lambda = (clamp(lo, -180, 180) * Math.PI) / 180;
    const phi = (clamp(la, -MAX_LAT, MAX_LAT) * Math.PI) / 180;
    return { x: lambda, y: Math.log(Math.tan(Math.PI / 4 + phi / 2)) };
  };
  const p = project(finite(lon, 0), finite(lat, 0));
  const width = options?.width;
  const height = options?.height;
  if (!width || !height) {
    return {
      x: round6((p.x + Math.PI) / (2 * Math.PI)),
      y: round6((Math.PI - p.y) / (2 * Math.PI)),
    };
  }
  const scale = options.scale && options.scale > 0 ? options.scale : width / (2 * Math.PI);
  const center =
    options.centerLon !== undefined || options.centerLat !== undefined
      ? project(finite(options.centerLon, 0), finite(options.centerLat, 0))
      : { x: 0, y: 0 };
  return {
    x: round6(width / 2 + (p.x - center.x) * scale),
    y: round6(height / 2 - (p.y - center.y) * scale),
  };
}
