#!/usr/bin/env node
/**
 * Deep asset-quality audit.
 *
 * `npm run audit` is the fast mechanical gate: notes + the handful of SVG
 * defects that can be proven without opinion. This is the longer look at the
 * visual layer itself — all of it, across every lesson graphic:
 *
 *   - readability: effective type size at 512px, contrast on paper, text
 *     collisions, labels floating without leaders, transformed text
 *   - composition: empty/sparse canvas, faint artwork, text-heavy cards
 *   - metadata: alt-text weight, description length, accessibility wiring
 *   - coverage: every lesson has an asset, every asset is referenced
 *   - history: assets never revised after their authoring commit
 *
 * It is deliberately separate from the CI gate and its baseline: this is a
 * work queue, not a new way to block a content PR. Rules with `--render` use
 * rsvg-convert + ImageMagick to measure what is actually on the page.
 *
 *   npm run audit:assets
 *   npm run audit:assets -- --render
 *   npm run audit:assets -- --grade 04 --all
 *   npm run audit:assets -- --render --report audit-assets.md
 *   npm run audit:assets -- --json
 *
 * Severity: high = defect, medium = likely weakness, low = style/metadata drift.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFrontmatter } from '../lib/frontmatter.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// --- arguments --------------------------------------------------------------
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const val = (flag, dflt = null) => {
  const i = argv.indexOf(flag);
  return i === -1 ? dflt : argv[i + 1] ?? dflt;
};
const SHOW_ALL = has('--all');
const AS_JSON = has('--json');
const DO_RENDER = has('--render');
const STRICT = has('--strict');
const NO_GIT = has('--no-git');
const GRADE = val('--grade');
const ONLY_PATH = val('--path');
const TOP = Number.parseInt(val('--top', '25'), 10);
const REPORT = val('--report');
const RENDER_CONCURRENCY = 8;
const REVIEWED_FILE = path.join(ROOT, 'tools', 'audit', 'reviewed-advisories.json');
const REVIEWED = loadReviewed();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function loadReviewed() {
  try {
    return JSON.parse(fs.readFileSync(REVIEWED_FILE, 'utf8'));
  } catch {
    return {};
  }
}

// --- house rules ------------------------------------------------------------
// docs/art-style.md: 512px canvas, 12px type floor, calm low-saturation palette.
const HOUSE_WIDTH = 512;
const TYPE_FLOOR = 12;
const ALLOWED_SIZES = [12, 12.5, 13, 14, 15, 24];
const PAPER = '#fdfbf7';
const WHITE = '#ffffff';
const MAX_SATURATION = 0.85;
const SPARSE_BBOX_COVERAGE = 0.55;
const FAINT_STD = 0.095;
const PREFERRED_ALT_MIN = 40;
const LONG_ALT = 320;
const LONG_DESC = 700;
// "Text-heavy" is a wall of labels with barely any drawn structure. A concept
// card with a handful of coloured boxes and 8-12 labels is a normal infographic,
// not a failure; calibrated against the 1,694-graphic corpus.
const TEXT_HEAVY_RULES = [
  { texts: 8, shapes: 2 },
  { texts: 14, shapes: 3 },
];
const TEXT_OVERLOAD_TEXTS = 30;
const TEXT_OVERLOAD_RATIO = 4; // text runs per drawn element

const RULES = {
  'render-failed': { severity: 'high', weight: 10 },
  'no-viewbox': { severity: 'high', weight: 8 },
  'missing-accessibility': { severity: 'high', weight: 8 },
  'aria-id-broken': { severity: 'high', weight: 8 },
  'duplicate-id': { severity: 'high', weight: 8 },
  'external-resource': { severity: 'high', weight: 8 },
  'effective-type-below-floor': { severity: 'high', weight: 8 },
  'text-off-canvas': { severity: 'high', weight: 8 },
  'low-contrast-text': { severity: 'medium', weight: 4 },
  'text-overlap': { severity: 'medium', weight: 4 },
  'sparse-canvas': { severity: 'medium', weight: 4 },
  'faint-artwork': { severity: 'medium', weight: 3 },
  'text-heavy': { severity: 'medium', weight: 3 },
  'garish-colour': { severity: 'medium', weight: 2 },
  'text-overload': { severity: 'medium', weight: 2 },
  'labels-float-free': { severity: 'low', weight: 2 },
  'text-in-transformed-group': { severity: 'low', weight: 1 },
  'wide-canvas': { severity: 'low', weight: 1 },
  'alt-long': { severity: 'low', weight: 1 },
  'desc-long': { severity: 'low', weight: 1 },
  'never-revised': { severity: 'low', weight: 3 },
};

// --- helpers ----------------------------------------------------------------
const rel = (p) => path.relative(ROOT, p);
const words = (s) => s.split(/\s+/).filter(Boolean).length;

function walk(dir, match) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, match));
    else if (match(entry.name)) out.push(full);
  }
  return out;
}

// `--path` narrows by asset file path, lesson file path, lesson id, or asset path.
// --- lesson metadata --------------------------------------------------------
const GRADE_NUM = GRADE ? (GRADE.toUpperCase() === 'K' ? 0 : Number.parseInt(GRADE, 10)) : null;

function lessonMatchesGradeAndPath(lesson, file) {
  if (GRADE_NUM !== null && lesson.grade !== GRADE_NUM) return false;
  if (
    ONLY_PATH &&
    !rel(file).includes(ONLY_PATH) &&
    !String(lesson.id ?? '').includes(ONLY_PATH) &&
    !lesson.assets.some((a) => a.path.includes(ONLY_PATH))
  ) {
    return false;
  }
  return true;
}

function lessonIndex() {
  const map = new Map();
  const allLessons = [];
  for (const file of walk(path.join(ROOT, 'curriculum', 'k-12'), (n) => /^lesson-.*\.md$/.test(n))) {
    const { data } = readFrontmatter(fs.readFileSync(file, 'utf8'));
    if (data?.kind !== 'lesson') continue;
    const lesson = {
      file: rel(file),
      id: data.id,
      grade: data.grade,
      title: data.title,
      assets: [],
      missing: [],
    };
    for (const asset of data.assets ?? []) {
      if (!asset?.path) continue;
      lesson.assets.push({ path: asset.path, alt: asset.alt ?? '', kind: asset.kind ?? 'image' });
      if (!fs.existsSync(path.join(ROOT, asset.path))) lesson.missing.push(asset.path);
    }
    allLessons.push(lesson);
  }
  const lessons = allLessons.filter((l) => lessonMatchesGradeAndPath(l, path.join(ROOT, l.file)));
  for (const lesson of lessons) {
    for (const asset of lesson.assets) {
      map.set(asset.path, { lesson, asset });
    }
  }
  return { map, lessons };
}

// --- git history ------------------------------------------------------------
function gitHistory() {
  if (NO_GIT) return new Map();
  let raw;
  try {
    raw = execFileSync(
      'git',
      ['log', '--format=@@%H|%ad|%s', '--date=short', '--name-status', '--', 'assets/images'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
  } catch {
    return new Map();
  }
  const commits = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('@@')) {
      const [hash, date, ...subject] = line.slice(2).split('|');
      cur = { hash, date, subject: subject.join('|'), files: [] };
      commits.push(cur);
    } else if (line.trim() && cur) {
      const parts = line.split('\t');
      const file = parts[parts.length - 1];
      if (file.endsWith('.svg')) cur.files.push({ file, status: parts[0] });
    }
  }
  const events = new Map();
  for (const c of commits) {
    for (const { file, status } of c.files) {
      if (!events.has(file)) events.set(file, []);
      events.get(file).push({ hash: c.hash, date: c.date, subject: c.subject, status });
    }
  }
  // Uncommitted edits count as revisions in the current working tree.
  events.dirty = new Set();
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--', 'assets/images'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    for (const line of status.split('\n')) {
      if (!line.trim()) continue;
      const file = line.slice(3).trim().replace(/^"|"$/g, '');
      if (file.endsWith('.svg')) events.dirty.add(file.split(' -> ').pop());
    }
  } catch {
    // no git status available; fall back to commit history only
  }
  return events;
}

function historyFor(events, file) {
  const list = events.get(rel(file)) ?? events.get(file) ?? [];
  if (!list.length) return null;
  const last = list[0];
  const added = list[list.length - 1];
  const worktreeModified = Boolean(events.dirty?.has(rel(file)));
  return {
    changes: list.length,
    added,
    last,
    worktreeModified,
    // A file authored once and still unrevised in the working tree.
    neverRevised:
      list.length === 1 &&
      !worktreeModified &&
      /^feat\(B-\d+\)/.test(added.subject) &&
      !added.subject.startsWith('feat(assets)'),
  };
}

// --- SVG measurement --------------------------------------------------------
const VOID = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'title', 'desc']);
const TAG_RE = /<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g;

const attr = (attrs, key) => {
  const m = attrs.match(new RegExp(`\\b${key}="([^"]*)"`));
  return m ? m[1] : null;
};
const numAttr = (attrs, key) => {
  const v = attr(attrs, key);
  return v === null ? null : Number.parseFloat(v);
};

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function translateOf(attrs) {
  const t = attr(attrs, 'transform');
  if (!t) return { dx: 0, dy: 0, skewed: false };
  const m = t.match(/translate\(\s*(-?[\d.]+)(?:[,\s]+(-?[\d.]+))?\s*\)/);
  const skewed = /(scale|rotate|matrix|skew)/.test(t);
  return {
    dx: m ? Number.parseFloat(m[1]) : 0,
    dy: m && m[2] ? Number.parseFloat(m[2]) : 0,
    skewed,
  };
}

const hexToRgb = (hex) => {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
};
const luminance = (hex) => {
  const c = hexToRgb(hex).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

function saturationOf(hex) {
  let h = hex.slice(1);
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length !== 6) return 0;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return 0;
  return l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
}

const isHex = (s) => typeof s === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(s.trim());

function blendHex(bg, fg, alpha) {
  const b = hexToRgb(bg);
  const f = hexToRgb(fg);
  const mixed = b.map((v, i) => v * (1 - alpha) + f[i] * alpha);
  return (
    '#' +
    mixed
      .map((v) =>
        Math.round(Math.max(0, Math.min(1, v)) * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

function styleHasExternal(attrs) {
  const style = attr(attrs, 'style');
  if (!style) return false;
  return /@import\b|url\(\s*["']?\s*(?:https?:)?\/\//i.test(style);
}

function measureSvg(src) {
  const clean = src.replace(/<!--[\s\S]*?-->/g, '');
  const texts = [];
  const circles = [];
  const lines = [];
  const ids = [];
  const fills = new Set();
  const strokes = new Set();
  const tagCounts = {};
  // Painted backgrounds (rect/circle/ellipse) in document order. Composited so
  // a 0.2-opacity tint is judged as the light card it actually is, not as a
  // saturated fill.
  const backgrounds = [];
  const findBackground = (px, py) => {
    let bg = PAPER;
    for (const b of backgrounds) {
      if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
        if (b.alpha >= 0.999) bg = b.fill;
        else if (b.alpha > 0) bg = blendHex(bg, b.fill, b.alpha);
      }
    }
    return bg;
  };
  let external = false;

  const stack = [
    {
      dx: 0,
      dy: 0,
      skewed: false,
      size: 16,
      anchor: 'start',
      fill: '#222222',
      bold: false,
      opacity: 1,
    },
  ];

  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(clean))) {
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    const attrs = m[3] || '';
    const selfClosing = m[4] === '/' || VOID.has(name);

    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    tagCounts[name] = (tagCounts[name] || 0) + 1;
    if (['script', 'foreignobject', 'image'].includes(name)) external = true;
    if (/(?:^|\s)on[a-z]+\s*=/i.test(attrs)) external = true;
    if (
      /(?:href|xlink:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(attrs) ||
      /(?:href|xlink:href|src)\s*=\s*["']\s*data:/i.test(attrs)
    ) {
      external = true;
    }
    if (styleHasExternal(attrs)) external = true;

    const parent = stack[stack.length - 1];
    const t = translateOf(attrs);
    const size = numAttr(attrs, 'font-size');
    const weight = attr(attrs, 'font-weight');
    const fill = attr(attrs, 'fill');
    const opacityAttr = Number.parseFloat(attr(attrs, 'opacity') ?? '1');
    const fillOpacityAttr = Number.parseFloat(attr(attrs, 'fill-opacity') ?? '1');
    const opacity =
      parent.opacity *
      (Number.isFinite(opacityAttr) ? opacityAttr : 1) *
      (Number.isFinite(fillOpacityAttr) ? fillOpacityAttr : 1);
    const frame = {
      dx: parent.dx + t.dx,
      dy: parent.dy + t.dy,
      skewed: parent.skewed || t.skewed,
      size: size !== null ? size : parent.size,
      anchor: attr(attrs, 'text-anchor') || parent.anchor,
      fill: fill || parent.fill,
      bold: weight ? weight === 'bold' || Number.parseInt(weight, 10) >= 700 : parent.bold,
      opacity,
    };

    const id = attr(attrs, 'id');
    if (id) ids.push(id);
    const f = attr(attrs, 'fill');
    if (isHex(f)) fills.add(f.toLowerCase());
    const s = attr(attrs, 'stroke');
    if (isHex(s)) strokes.add(s.toLowerCase());
    const style = attr(attrs, 'style');
    if (style) {
      for (const c of style.match(/#[0-9a-fA-F]{3,6}\b/g) || []) {
        if (style.includes(`fill:${c}`) || style.includes(`fill: ${c}`)) fills.add(c.toLowerCase());
        if (style.includes(`stroke:${c}`) || style.includes(`stroke: ${c}`)) strokes.add(c.toLowerCase());
      }
    }

    if (isHex(frame.fill) && !frame.skewed && frame.opacity > 0) {
      const bg = { fill: frame.fill.toLowerCase(), alpha: Math.min(1, frame.opacity) };
      if (name === 'rect') {
        const x = numAttr(attrs, 'x') ?? 0;
        const y = numAttr(attrs, 'y') ?? 0;
        const w = numAttr(attrs, 'width');
        const h = numAttr(attrs, 'height');
        if (w !== null && h !== null) {
          backgrounds.push({ x: x + frame.dx, y: y + frame.dy, w, h, ...bg });
        }
      } else if (name === 'circle') {
        const cx = numAttr(attrs, 'cx') ?? 0;
        const cy = numAttr(attrs, 'cy') ?? 0;
        const r = numAttr(attrs, 'r');
        if (r !== null) {
          backgrounds.push({ x: cx + frame.dx - r, y: cy + frame.dy - r, w: 2 * r, h: 2 * r, ...bg });
        }
      } else if (name === 'ellipse') {
        const cx = numAttr(attrs, 'cx') ?? 0;
        const cy = numAttr(attrs, 'cy') ?? 0;
        const rx = numAttr(attrs, 'rx');
        const ry = numAttr(attrs, 'ry');
        if (rx !== null && ry !== null) {
          backgrounds.push({
            x: cx + frame.dx - rx,
            y: cy + frame.dy - ry,
            w: 2 * rx,
            h: 2 * ry,
            ...bg,
          });
        }
      }
    }

    if (name === 'text') {
      const close = clean.indexOf('</text>', TAG_RE.lastIndex);
      if (close !== -1) {
        const raw = clean.slice(TAG_RE.lastIndex, close);
        const content = decodeEntities(raw.replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim();
        if (content) {
          const x = numAttr(attrs, 'x') ?? 0;
          const y = numAttr(attrs, 'y') ?? 0;
          texts.push({
            content,
            size: frame.size,
            x: x + frame.dx,
            y: y + frame.dy,
            anchor: frame.anchor,
            fill: frame.fill,
            bold: frame.bold,
            skewed: frame.skewed,
            background: findBackground(x + frame.dx, y + frame.dy - frame.size * 0.25),
          });
        }
        TAG_RE.lastIndex = close + '</text>'.length;
      }
      continue;
    }

    if (name === 'circle') {
      const cx = numAttr(attrs, 'cx') ?? 0;
      const cy = numAttr(attrs, 'cy') ?? 0;
      const r = numAttr(attrs, 'r') ?? 0;
      circles.push({ cx: cx + frame.dx, cy: cy + frame.dy, r });
    } else if (name === 'line') {
      lines.push({
        x1: numAttr(attrs, 'x1') ?? 0,
        y1: numAttr(attrs, 'y1') ?? 0,
        x2: numAttr(attrs, 'x2') ?? 0,
        y2: numAttr(attrs, 'y2') ?? 0,
      });
    }

    if (!selfClosing) stack.push(frame);
  }

  const idsCount = new Map();
  for (const id of ids) idsCount.set(id, (idsCount.get(id) || 0) + 1);
  const duplicateIds = [...idsCount].filter(([, c]) => c > 1).map(([id]) => id);

  const labelled = attr(clean, 'aria-labelledby');
  const missingAriaIds = labelled
    ? labelled
        .split(/\s+/)
        .filter(Boolean)
        .filter((id) => !idsCount.has(id))
    : [];

  const vbMatch = clean.match(/viewBox="([^"]+)"/);
  let vb = null;
  if (vbMatch) {
    const nums = vbMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      vb = { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
    }
  }

  // Count visual elements, excluding the full-canvas paper rect.
  let visualElements = 0;
  for (const [tag, count] of Object.entries(tagCounts)) {
    if (!['path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect'].includes(tag)) continue;
    if (tag !== 'rect') {
      visualElements += count;
      continue;
    }
    // Count rects except the paper background.
    let plainRects = 0;
    const rectRe = /<rect\b([^>]*)>/g;
    let rm;
    while ((rm = rectRe.exec(clean))) {
      const a = rm[1];
      const w = numAttr(a, 'width');
      const h = numAttr(a, 'height');
      const x = numAttr(a, 'x') ?? 0;
      const y = numAttr(a, 'y') ?? 0;
      const isBg =
        vb &&
        w !== null &&
        h !== null &&
        w >= vb.w * 0.95 &&
        h >= vb.h * 0.95 &&
        x <= vb.x + vb.w * 0.02 &&
        y <= vb.y + vb.h * 0.02;
      if (!isBg) plainRects += 1;
    }
    visualElements += plainRects;
  }

  return {
    vb,
    texts,
    circles,
    lines,
    fills: [...fills],
    strokes: [...strokes],
    duplicateIds,
    missingAriaIds,
    hasRole: /role="img"/.test(clean),
    hasTitle: /<title[\s>]/.test(src) && !/<title[^>]*>\s*<\/title>/.test(src),
    hasDesc: /<desc[\s>]/.test(src) && !/<desc[^>]*>\s*<\/desc>/.test(src),
    external: external || /<style\b[\s\S]*?@import\b/i.test(clean),
    tagCounts,
    visualElements,
  };
}

// --- static findings --------------------------------------------------------
function analyzeStatic(file, src, lessonInfo, history) {
  const findings = [];
  const add = (rule, detail) => findings.push({ rule, ...RULES[rule], detail });

  const m = measureSvg(src);
  const { vb, texts, circles, lines } = m;

  if (!vb) add('no-viewbox', 'no usable viewBox — the SVG cannot scale predictably');

  if (!m.hasRole || !m.hasTitle || !m.hasDesc) {
    const missing = [];
    if (!m.hasRole) missing.push('role="img"');
    if (!m.hasTitle) missing.push('<title>');
    if (!m.hasDesc) missing.push('<desc>');
    add('missing-accessibility', `missing ${missing.join(', ')}`);
  }
  if (m.missingAriaIds.length) {
    add('aria-id-broken', `aria-labelledby points at missing id(s): ${m.missingAriaIds.join(', ')}`);
  }
  if (m.duplicateIds.length) {
    add('duplicate-id', `duplicate id(s): ${m.duplicateIds.slice(0, 4).join(', ')}`);
  }
  if (m.external) {
    add('external-resource', 'contains a script, external image/link, style import, or event handler');
  }

  const vw = vb?.w ?? HOUSE_WIDTH;
  const vh = vb?.h ?? HOUSE_WIDTH;

  // Typography, normalized to the 512px house width.
  const runs = texts.map((t) => ({ ...t, effective: (t.size * HOUSE_WIDTH) / vw }));
  const minRun = runs.reduce(
    (a, b) => (b.effective < a.effective ? b : a),
    runs[0] ?? null,
  );
  if (minRun && minRun.effective < TYPE_FLOOR - 0.05) {
    const below = runs.filter((r) => r.effective < TYPE_FLOOR - 0.05).length;
    add(
      'effective-type-below-floor',
      `${below} text run(s) under 12px at 512px width; smallest is ${minRun.size}px in a ${vw}px canvas = ${minRun.effective.toFixed(1)}px ("${minRun.content.slice(0, 28)}")`,
    );
  }

  if (vw > HOUSE_WIDTH) {
    add('wide-canvas', `viewBox is ${vw}px wide (>512px), which shrinks effective type`);
  }

  // Off-canvas text and transformed text — same geometry as tools/audit/hygiene.mjs,
  // relative to the viewBox origin (some trimmed canvases start at x/y > 0).
  const vx = vb?.x ?? 0;
  const offCanvas = [];
  const transformed = [];
  for (const t of runs) {
    if (t.skewed) {
      transformed.push(t);
      continue;
    }
    const w = t.content.length * t.size * 0.47;
    const left = t.anchor === 'middle' ? t.x - w / 2 : t.anchor === 'end' ? t.x - w : t.x;
    const right = left + w;
    if (right > vx + vw - 2 || left < vx + 2) {
      offCanvas.push(
        `"${t.content.slice(0, 28)}" spans ${(left - vx).toFixed(0)}..${(right - vx).toFixed(0)} of ${vw}px`,
      );
    }
  }
  if (offCanvas.length) {
    add('text-off-canvas', `${offCanvas.length} text run(s) cross the canvas edge: ${offCanvas[0]}`);
  }
  if (transformed.length) {
    add(
      'text-in-transformed-group',
      `${transformed.length} text run(s) inside scale/rotate/matrix — verify by eye`,
    );
  }

  // Text collisions, using translated canvas positions.
  const boxes = runs
    .filter((t) => !t.skewed)
    .map((t) => {
      const w = t.content.length * t.size * 0.47;
      const left = t.anchor === 'middle' ? t.x - w / 2 : t.anchor === 'end' ? t.x - w : t.x;
      return { left, top: t.y - t.size * 0.82, right: left + w, bottom: t.y + t.size * 0.18, t };
    });
  const collisions = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ox > 6 && oy > 5) {
        const minArea = Math.min(
          (a.right - a.left) * (a.bottom - a.top),
          (b.right - b.left) * (b.bottom - b.top),
        );
        if (ox * oy > 0.2 * minArea) {
          collisions.push(`"${a.t.content.slice(0, 22)}" × "${b.t.content.slice(0, 22)}"`);
        }
      }
    }
  }
  if (collisions.length) {
    add('text-overlap', `${collisions.length} likely label collision(s): ${collisions[0]}`);
  }

  // Contrast of text against the paper / white base, or the painted shape behind
  // it when one is found. Text on its own dark card is judged against that card.
  const lowContrast = [];
  for (const t of runs) {
    if (!isHex(t.fill)) continue;
    const fill = t.fill.toLowerCase();
    if (fill === WHITE || fill === PAPER) continue;
    const large = t.effective >= 24 || (t.bold && t.effective >= 18.66);
    const need = large ? 3 : 4.5;
    const backgrounds = t.background ? [t.background] : [PAPER, WHITE];
    const ratios = backgrounds.map((base) => contrast(fill, base));
    if (ratios.every((ratio) => ratio < need)) {
      lowContrast.push({
        fill,
        ratio: Math.min(...ratios),
        background: backgrounds.length === 1 ? backgrounds[0] : 'paper/white',
        text: t.content.slice(0, 24),
        size: t.effective,
      });
    }
  }
  if (lowContrast.length) {
    const worst = lowContrast.reduce((a, b) => (b.ratio < a.ratio ? b : a));
    const fills = [...new Set(lowContrast.map((x) => x.fill))].slice(0, 5);
    add(
      'low-contrast-text',
      `${lowContrast.length} run(s) below contrast floor; ${worst.fill} at ${worst.ratio.toFixed(2)}:1 on ${worst.background} ("${worst.text}"); fills ${fills.join(' ')}`,
    );
  }

  // Callout markers with no connector anywhere.
  const markers = circles.filter((c) => c.r > 2.5 && c.r <= 8);
  if (markers.length >= 2 && markers.length <= 5 && lines.length === 0) {
    add(
      'labels-float-free',
      `${markers.length} marker-sized circles, zero leader lines — check whether labels point at anything`,
    );
  }

  // Saturated colours outside the calm palette.
  const garish = [...new Set([...m.fills, ...m.strokes])].filter(
    (c) => isHex(c) && saturationOf(c) > MAX_SATURATION,
  );
  if (garish.length) add('garish-colour', `saturated colour(s): ${garish.join(' ')}`);

  // Composition signals that do not need a renderer.
  const textCount = texts.length;
  if (TEXT_HEAVY_RULES.some((r) => textCount >= r.texts && m.visualElements <= r.shapes)) {
    add(
      'text-heavy',
      `${textCount} text runs vs ${m.visualElements} drawing element(s) — a wall of text with almost no drawn structure`,
    );
  }
  if (
    textCount >= TEXT_OVERLOAD_TEXTS &&
    textCount / Math.max(m.visualElements, 1) >= TEXT_OVERLOAD_RATIO
  ) {
    add(
      'text-overload',
      `${textCount} text runs against ${m.visualElements} drawing element(s) — ${Math.round(textCount / Math.max(m.visualElements, 1))} labels per element`,
    );
  }

  // Lesson alt/desc weight (readability for screen-reader users).
  if (lessonInfo) {
    const alt = lessonInfo.asset.alt;
    if (!alt || !alt.trim()) add('missing-accessibility', 'lesson asset has no alt text');
    else if (alt.trim().length < PREFERRED_ALT_MIN) {
      add('missing-accessibility', `alt text is only ${alt.trim().length} chars`);
    } else if (alt.trim().length > LONG_ALT) {
      add('alt-long', `${alt.trim().length}-char alt text — consider trimming to the teaching point`);
    }
  }

  // History as a work-queue signal, not a defect in the drawing itself.
  if (history?.neverRevised) {
    add('never-revised', `untouched since ${history.added.subject} (${history.added.date})`);
  }

  return { findings, metrics: measureSummary(m, runs) };
}

function measureSummary(m, runs) {
  const uniqueSizes = [...new Set(runs.map((r) => Number(r.effective.toFixed(1))))].sort((a, b) => a - b);
  const offLadder = new Set(
    runs
      .map((r) => Number(r.effective.toFixed(1)))
      .filter((s) => !ALLOWED_SIZES.includes(s)),
  );
  return {
    texts: runs.length,
    visualElements: m.visualElements,
    shapes: {
      paths: m.tagCounts.path ?? 0,
      circles: m.tagCounts.circle ?? 0,
      rects: m.tagCounts.rect ?? 0,
      lines: m.tagCounts.line ?? 0,
    },
    sizes: uniqueSizes,
    offLadderSizes: [...offLadder],
    viewBox: m.vb ? `${m.vb.w}x${m.vb.h}` : null,
  };
}

// --- optional render metrics ------------------------------------------------
async function renderMetrics(svgFiles) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'we-asset-quality-'));
  const results = new Map();
  let cursor = 0;
  async function worker() {
    while (cursor < svgFiles.length) {
      const file = svgFiles[cursor++];
      const name = rel(file);
      const png = path.join(tmp, `${path.basename(file, '.svg')}.png`);
      try {
        await execFileAsync('rsvg-convert', ['-w', '256', file, '-o', png], { timeout: 30000 });
        const buf = fs.readFileSync(png);
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        const fmt = await execFileAsync('magick', [
          png,
          '-format',
          '%k %[fx:mean] %[fx:standard_deviation]',
          'info:',
        ]);
        const [colors, mean, std] = fmt.stdout.trim().split(/\s+/).map(Number);
        const trim = await execFileAsync('magick', [
          png,
          '-fuzz',
          '4%',
          '-trim',
          '-format',
          '%wx%h%O',
          'info:',
        ]);
        const tm = trim.stdout.trim().match(/^(\d+)x(\d+)\+(-?\d+)\+(-?\d+)$/);
        const bboxW = tm ? Number(tm[1]) : 0;
        const bboxH = tm ? Number(tm[2]) : 0;
        const coverage = w && h ? Math.min(1, (bboxW * bboxH) / (w * h)) : 0;
        results.set(name, {
          ok: true,
          width: w,
          height: h,
          colors,
          mean,
          std,
          bboxCoverage: Number(coverage.toFixed(3)),
        });
      } catch (err) {
        results.set(name, { ok: false, error: (err.message || String(err)).slice(0, 160) });
      }
    }
  }
  await Promise.all(Array.from({ length: RENDER_CONCURRENCY }, worker));
  fs.rmSync(tmp, { recursive: true, force: true });
  return results;
}

// --- run --------------------------------------------------------------------
async function main() {
  const { map: lessonsByAsset, lessons } = lessonIndex();
  const allSvgFiles = walk(path.join(ROOT, 'assets'), (n) => n.endsWith('.svg'));
  const selectedLessonPaths = new Set(
    lessons.flatMap((l) => l.assets.map((a) => a.path)),
  );
  const assets = allSvgFiles.filter((f) => {
    const name = rel(f);
    if (lessonsByAsset.has(name)) return selectedLessonPaths.has(name);
    // An asset no lesson references: only surface it in an unfiltered run.
    if (GRADE_NUM !== null) return false;
    return !ONLY_PATH || name.includes(ONLY_PATH);
  });
  const histories = gitHistory();

  // Coverage: referenced assets that do not exist, and existing files nobody uses.
  const referenced = new Set(selectedLessonPaths);
  const allSvgRel = new Set(allSvgFiles.map((f) => rel(f)));
  const unreferenced = assets.map(rel).filter((p) => !referenced.has(p));
  const missingRefs = lessons.flatMap((l) => l.missing);

  const render =
    DO_RENDER && assets.length
      ? await renderMetrics(assets)
      : new Map();

  const records = [];
  for (const file of assets) {
    const src = fs.readFileSync(file, 'utf8');
    const name = rel(file);
    const lessonInfo = lessonsByAsset.get(name) ?? null;
    const history = historyFor(histories, file);
    const { findings, metrics } = analyzeStatic(file, src, lessonInfo, history);

    if (DO_RENDER) {
      const r = render.get(name);
      if (!r || !r.ok) {
        const err = r?.error ?? 'no render result';
        findings.push({
          rule: 'render-failed',
          ...RULES['render-failed'],
          detail: `rsvg-convert failed: ${err}`,
        });
      } else {
        if (r.bboxCoverage < SPARSE_BBOX_COVERAGE) {
          findings.push({
            rule: 'sparse-canvas',
            ...RULES['sparse-canvas'],
            detail: `artwork fills only ${Math.round(r.bboxCoverage * 100)}% of the canvas (trim box)`,
          });
        }
        if (r.std < FAINT_STD) {
          findings.push({
            rule: 'faint-artwork',
            ...RULES['faint-artwork'],
            detail: `rendered tonal spread is only ${r.std.toFixed(3)} — light or almost empty`,
          });
        }
      }
    }

    const fileHash = sha256(fs.readFileSync(file));
    const reviewedFindings = [];
    const activeFindings = findings.filter((f) => {
      const entry = REVIEWED[f.rule]?.[name];
      if (entry && entry.sha256 === fileHash) {
        reviewedFindings.push({ rule: f.rule, severity: f.severity, detail: f.detail, note: entry.note });
        return false;
      }
      return true;
    });

    const score = activeFindings.reduce((s, f) => s + f.weight, 0);
    const highCount = activeFindings.filter((f) => f.severity === 'high').length;
    const priority =
      highCount > 0 || score >= 12
        ? 'high'
        : score >= 6
          ? 'medium'
          : score >= 2
            ? 'low'
            : 'clear';
    records.push({
      file: name,
      id: path.basename(file).match(/^L\.\d{2}\.\d{3}\.\d{2}/)?.[0] ?? null,
      grade: lessonInfo?.lesson.grade ?? null,
      lesson: lessonInfo ? lessonInfo.lesson.id : null,
      lessonTitle: lessonInfo?.lesson.title ?? null,
      alt: lessonInfo?.asset.alt ?? null,
      score,
      priority,
      findings: activeFindings,
      ...(reviewedFindings.length ? { reviewed: reviewedFindings } : {}),
      metrics,
      render: render.get(name) ?? null,
      history: history
        ? {
            changes: history.changes,
            added: history.added,
            last: history.last,
            neverRevised: history.neverRevised,
          }
        : null,
    });
  }

  records.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  if (STRICT) {
    const blocking = records.filter((r) =>
      r.findings.some((f) => f.severity === 'high' || f.severity === 'medium'),
    );
    if (blocking.length) {
      console.error(`FAIL: ${blocking.length} asset(s) have high/medium findings.`);
      for (const r of blocking.slice(0, 20)) {
        console.error(`  ${r.file}: ${r.findings.filter((f) => f.severity !== 'low').map((f) => f.rule).join(', ')}`);
      }
      process.exit(1);
    }
  }

  // Aggregate counts by rule.
  const byRule = new Map();
  const reviewedByRule = new Map();
  for (const rec of records) {
    for (const f of rec.findings) {
      if (!byRule.has(f.rule)) byRule.set(f.rule, { rule: f.rule, ...RULES[f.rule], assets: [] });
      byRule.get(f.rule).assets.push(rec.file);
    }
    for (const f of rec.reviewed ?? []) {
      if (!reviewedByRule.has(f.rule)) reviewedByRule.set(f.rule, { rule: f.rule, assets: [] });
      reviewedByRule.get(f.rule).assets.push(rec.file);
    }
  }
  const ruleSummary = [...byRule.values()].sort(
    (a, b) => b.assets.length - a.assets.length || a.rule.localeCompare(b.rule),
  );
  const reviewedSummary = [...reviewedByRule.values()].sort(
    (a, b) => b.assets.length - a.assets.length || a.rule.localeCompare(b.rule),
  );
  const reviewedCount = reviewedSummary.reduce((sum, r) => sum + r.assets.length, 0);

  const priorityCounts = { high: 0, medium: 0, low: 0, clear: 0 };
  for (const r of records) priorityCounts[r.priority] += 1;

  const gradeCounts = {};
  for (const r of records) {
    const g = r.grade === null ? '?' : r.grade === 0 ? 'K' : String(r.grade).padStart(2, '0');
    gradeCounts[g] ??= { total: 0, high: 0, medium: 0, low: 0, clear: 0, score: 0 };
    gradeCounts[g].total += 1;
    gradeCounts[g][r.priority] += 1;
    gradeCounts[g].score += r.score;
  }
  const gradeRows = Object.entries(gradeCounts)
    .sort((a, b) => {
      const ga = a[0] === 'K' ? 0 : a[0] === '?' ? 99 : Number(a[0]);
      const gb = b[0] === 'K' ? 0 : b[0] === '?' ? 99 : Number(b[0]);
      return ga - gb;
    })
    .map(([grade, v]) => ({
      grade,
      ...v,
      avgScore: Number((v.score / v.total).toFixed(2)),
    }));

  const neverRevised = records.filter((r) =>
    r.findings.some((f) => f.rule === 'never-revised'),
  );
  const revisedLast = {};
  for (const r of records) {
    const d = r.history?.last?.date ?? 'unknown';
    const month = d.slice(0, 7);
    revisedLast[month] = (revisedLast[month] || 0) + 1;
  }

  // --- output ---------------------------------------------------------------
  if (AS_JSON) {
    console.log(
      JSON.stringify(
        {
          generated: new Date().toISOString().slice(0, 10),
          rendered: DO_RENDER,
          totals: {
            assets: records.length,
            lessons: lessons.length,
            priority: priorityCounts,
            neverRevised: neverRevised.length,
            reviewed: {
              total: reviewedCount,
              rules: reviewedSummary.map((r) => ({ rule: r.rule, assets: r.assets.length })),
            },
            unreferenced: unreferenced.length,
            missingRefs: missingRefs.length,
          },
          cohorts: { lastChangedMonth: revisedLast },
          rules: ruleSummary.map((r) => ({
            rule: r.rule,
            severity: r.severity,
            weight: r.weight,
            assets: r.assets.length,
            files: r.assets,
          })),
          grades: gradeRows,
          unreferenced,
          missingRefs,
          assets: records,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const out = [];
  const push = (s = '') => out.push(s);

  push('Deep asset-quality audit');
  push(`Generated: ${new Date().toISOString().slice(0, 10)}${DO_RENDER ? ' (rendered pass)' : ' (static pass — add --render for layout metrics)'}`);
  push('');
  push(`Audited ${records.length} SVG asset(s) for ${lessons.length} lesson(s).`);
  push(
    `Priority: ${priorityCounts.high} high, ${priorityCounts.medium} medium, ${priorityCounts.low} low, ${priorityCounts.clear} clear.`,
  );
  const neverRevisedAll = records.filter((r) => r.history?.neverRevised).length;
  push(
    `Cohorts: ${neverRevisedAll} never revised after authoring (${neverRevised.length} active); ` +
      Object.entries(revisedLast)
        .sort()
        .map(([m, c]) => `${m}: ${c}`)
        .join(', '),
  );
  if (reviewedCount) {
    push(
      `Reviewed advisories dismissed: ${reviewedCount} (` +
        reviewedSummary.map((r) => `${r.rule} ${r.assets.length}`).join(', ') +
        ').',
    );
  }
  push(
    `Coverage: ${referenced.size} asset reference(s); ${unreferenced.length} unreferenced; ${missingRefs.length} missing.`,
  );
  push('');
  push('Findings by rule');
  push('  ' + 'Rule'.padEnd(30) + 'Severity'.padEnd(10) + 'Assets'.padStart(7) + '  Weight');
  for (const r of ruleSummary) {
    push(
      `  ${r.rule.padEnd(30)}${r.severity.padEnd(10)}${String(r.assets.length).padStart(7)}  ${String(r.weight).padStart(3)}`,
    );
  }
  if (!ruleSummary.length) push('  none');

  if (unreferenced.length || missingRefs.length) {
    push('');
    push('Coverage exceptions');
    for (const p of unreferenced.slice(0, 20)) push(`  unreferenced: ${p}`);
    for (const p of missingRefs.slice(0, 20)) push(`  missing reference: ${p}`);
  }

  push('');
  push('By grade');
  push('  ' + 'Grade'.padEnd(7) + 'Assets'.padStart(7) + 'High'.padStart(6) + 'Med'.padStart(6) + 'Low'.padStart(6) + 'Clear'.padStart(7) + 'Avg score'.padStart(11));
  for (const g of gradeRows) {
    push(
      '  ' +
        g.grade.padEnd(7) +
        String(g.total).padStart(7) +
        String(g.high).padStart(6) +
        String(g.medium).padStart(6) +
        String(g.low).padStart(6) +
        String(g.clear).padStart(7) +
        String(g.avgScore).padStart(11),
    );
  }

  // One or two concrete examples for every rule, so the table is actionable.
  if (ruleSummary.length) {
    push('');
    push('Examples by rule');
    for (const r of ruleSummary) {
      const samples = records.filter((rec) => rec.findings.some((f) => f.rule === r.rule)).slice(0, 3);
      push(`  ${r.rule} (${r.assets.length})`);
      for (const s of samples) {
        const f = s.findings.find((x) => x.rule === r.rule);
        push(`    ${s.file} — ${f.detail}`);
      }
    }
  }

  const shown = SHOW_ALL ? records.filter((r) => r.findings.length) : records.filter((r) => r.findings.length).slice(0, TOP);
  push('');
  push(SHOW_ALL ? 'All flagged assets' : `Top ${shown.length} priority assets (use --all for every flagged asset)`);
  for (const r of shown) {
    const reasons = r.findings.map((f) => `${f.rule}: ${f.detail}`).join('; ');
    push(
      `  ${String(r.score).padStart(3)}  ${r.priority.padEnd(6)}  grade ${r.grade === null ? '?' : r.grade}  ${r.file}`,
    );
    push(`       ${reasons}`);
  }

  if (neverRevised.length) {
    push('');
    push(`Never revised after authoring (${neverRevised.length})`);
    for (const r of neverRevised.slice().sort((a, b) => b.score - a.score)) {
      push(`  ${String(r.score).padStart(3)}  ${r.priority.padEnd(6)}  ${r.file}`);
    }
  }

  push('');
  const text = out.join('\n') + '\n';
  console.log(text);

  if (REPORT) {
    const md = buildMarkdownReport({
      records,
      lessons,
      ruleSummary,
      reviewedSummary,
      reviewedCount,
      priorityCounts,
      gradeRows,
      neverRevised,
      neverRevisedAll,
      revisedLast,
      unreferenced,
      missingRefs,
      rendered: DO_RENDER,
      top: Math.max(TOP, 50),
    });
    fs.writeFileSync(path.resolve(REPORT), md);
    console.log(`Wrote report: ${path.resolve(REPORT)}`);
  }
}

function buildMarkdownReport({
  records,
  lessons,
  ruleSummary,
  reviewedSummary,
  reviewedCount,
  priorityCounts,
  gradeRows,
  neverRevised,
  neverRevisedAll,
  revisedLast,
  unreferenced,
  missingRefs,
  rendered,
  top,
}) {
  const lines = [];
  lines.push('# Asset quality audit');
  lines.push('');
  lines.push(`Generated ${new Date().toISOString().slice(0, 10)}${rendered ? ' with rendered layout metrics.' : ' with static checks only.'}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Assets audited: **${records.length}** across **${lessons.length}** lessons.`);
  lines.push(
    `- Priority queue: **${priorityCounts.high} high**, **${priorityCounts.medium} medium**, **${priorityCounts.low} low**, ${priorityCounts.clear} clear.`,
  );
  if (reviewedCount) {
    lines.push(
      `- Reviewed advisory dismissals: **${reviewedCount}** (${reviewedSummary
        .map((r) => `${r.rule} ${r.assets.length}`)
        .join(', ')}); see \`tools/audit/reviewed-advisories.json\`.`,
    );
  }
  lines.push(
    `- Never revised after authoring: **${neverRevisedAll}** (${neverRevised.length} active finding(s)).`,
  );
  lines.push(`- Coverage: ${unreferenced.length} unreferenced SVG(s), ${missingRefs.length} missing reference(s).`);
  lines.push(
    `- Last-changed cohort: ${Object.entries(revisedLast)
      .sort()
      .map(([m, c]) => `${m}: ${c}`)
      .join(', ')}.`,
  );
  lines.push('');
  lines.push('## Findings by rule');
  lines.push('');
  lines.push('| Rule | Severity | Weight | Assets |');
  lines.push('|---|---|---:|---:|');
  for (const r of ruleSummary) lines.push(`| \`${r.rule}\` | ${r.severity} | ${r.weight} | ${r.assets.length} |`);
  if (!ruleSummary.length) lines.push('| _none_ | | | 0 |');
  lines.push('');
  if (reviewedSummary?.length) {
    lines.push('## Reviewed advisory dismissals');
    lines.push('');
    lines.push('These advisory findings were inspected and accepted as intentional; the ledger stores the reviewed file hash so any edit reopens the finding.');
    lines.push('');
    lines.push('| Rule | Assets |');
    lines.push('|---|---:|');
    for (const r of reviewedSummary) lines.push(`| \`${r.rule}\` | ${r.assets.length} |`);
    lines.push('');
  }
  lines.push('## Grade distribution');
  lines.push('');
  lines.push('| Grade | Assets | High | Medium | Low | Clear | Avg score |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const g of gradeRows) {
    lines.push(`| ${g.grade} | ${g.total} | ${g.high} | ${g.medium} | ${g.low} | ${g.clear} | ${g.avgScore} |`);
  }
  lines.push('');
  lines.push('## Touch-up history');
  lines.push('');
  lines.push('Cohorts are based on git history for `assets/images/`. An asset listed as *never revised* was authored once and has not had a later repair or polish pass.');
  lines.push('');
  lines.push('| Last changed | Assets |');
  lines.push('|---|---:|');
  for (const [m, c] of Object.entries(revisedLast).sort()) lines.push(`| ${m} | ${c} |`);
  lines.push('');
  lines.push(`### Never revised after authoring (${neverRevised.length})`);
  lines.push('');
  lines.push('| Score | Priority | Grade | Asset | Why it needs a look |');
  lines.push('|---:|---|---:|---|---|');
  for (const r of neverRevised.slice().sort((a, b) => b.score - a.score)) {
    const why = r.findings.map((f) => f.rule).join(', ') || '—';
    lines.push(`| ${r.score} | ${r.priority} | ${r.grade ?? '?'} | \`${r.file}\` | ${why} |`);
  }
  lines.push('');
  lines.push(`## Priority queue (top ${top} flagged assets)`);
  lines.push('');
  lines.push('| Score | Priority | Grade | Asset | Findings |');
  lines.push('|---:|---|---:|---|---|');
  for (const r of records.filter((x) => x.findings.length).slice(0, top)) {
    const why = r.findings.map((f) => `${f.rule} (${f.detail})`).join('; ');
    lines.push(`| ${r.score} | ${r.priority} | ${r.grade ?? '?'} | \`${r.file}\` | ${why.replace(/\|/g, '\\|')} |`);
  }
  lines.push('');
  lines.push('## Rule examples');
  lines.push('');
  for (const r of ruleSummary) {
    lines.push(`### \`${r.rule}\` — ${r.assets.length} asset(s), weight ${r.weight}, ${r.severity}`);
    lines.push('');
    for (const file of r.assets.slice(0, 8)) {
      const rec = records.find((x) => x.file === file);
      const f = rec?.findings.find((x) => x.rule === r.rule);
      lines.push(`- \`${file}\` — ${f?.detail ?? ''}`);
    }
    if (r.assets.length > 8) lines.push(`- …${r.assets.length - 8} more`);
    lines.push('');
  }
  return lines.join('\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
