import { scanDocument } from './assets/scanic/1.7.1/scanic.js';

// Scanic reports coordinates in the input pixel grid. Use the same framing
// decision on the live overlay and the final exposure, whatever its orientation.
function framingIssue(points, confidence, width, height, final) {
  if (confidence < 0.6 || !points.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)
    && p.x > width * 0.012 && p.x < width * 0.988 && p.y > height * 0.012 && p.y < height * 0.988)) return 'edges';
  let twiceArea = 0;
  const lengths = [];
  for (let index = 0; index < 4; index++) {
    const a = points[index], b = points[(index + 1) % 4], c = points[(index + 2) % 4];
    const dx = b.x - a.x, dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    // Reject folded or severely foreshortened quadrilaterals.
    if (dx * (c.y - b.y) - dy * (c.x - b.x) <= 0.35 * length * Math.hypot(c.x - b.x, c.y - b.y)) return 'edges';
    lengths.push(length);
    twiceArea += a.x * b.y - b.x * a.y;
  }
  const across = Math.min(lengths[0], lengths[2]), down = Math.min(lengths[1], lengths[3]);
  if (final && (Math.min(width, height) < 750 || Math.max(width, height) < 950)) return 'unavailable';
  // A landscape sheet can fill a portrait camera's width while leaving a lot
  // of space above and below. Measure against the area it could actually fill.
  const fit = Math.min(width / across, height / down);
  if (twiceArea / (2 * across * down * fit * fit) < 0.32
    || (final && (Math.min(across, down) < 750 || Math.max(across, down) < 950))) return 'closer';
  return null;
}

function interpolate(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function grayAt(data, i) {
  return (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >>> 8;
}

function paperMargins(frame, [tl, tr, br, bl], requireSurround) {
  const { data, width, height } = frame;
  const pointAt = (u, v) => interpolate(interpolate(tl, bl, v), interpolate(tr, br, v), u);
  const at = (u, v) => {
    const p = pointAt(u, v);
    const x = Math.round(p.x), y = Math.round(p.y);
    if (x < 0 || x >= width || y < 0 || y >= height) return NaN;
    return grayAt(data, (y * width + x) * 4);
  };
  // A sharp screen rim or desk surrounding a small bright sheet is not a
  // useful crop. Compare the four inner margins with the page's own paper tone.
  const paper = [];
  for (let row = 1; row <= 9; row++) for (let col = 1; col <= 9; col++) paper.push(at(col / 10, row / 10));
  paper.sort((a, b) => a - b);
  const marginMinimum = Math.max(64, paper[64] * 0.65);
  const margins = [0, 0, 0, 0], surround = [0, 0, 0, 0];
  for (let n = 1; n <= 11; n++) {
    const t = n / 12;
    // A single printed rule can coincide with an entire inset line on a W-2.
    const lit = [0, 0, 0, 0];
    for (const inset of [0.015, 0.03, 0.045]) {
      const values = [at(t, inset), at(1 - inset, t), at(t, 1 - inset), at(inset, t)];
      for (let side = 0; side < 4; side++) if (values[side] >= marginMinimum) lit[side]++;
    }
    for (let side = 0; side < 4; side++) if (lit[side] >= 2) margins[side]++;
    if (requireSurround) {
      const inside = [at(t, 0.025), at(0.975, t), at(t, 0.975), at(0.025, t)];
      const outside = [at(t, -0.012), at(1.012, t), at(t, 1.012), at(-0.012, t)];
      for (let side = 0; side < 4; side++) if (inside[side] - outside[side] >= 20) surround[side]++;
    }
  }
  return margins.filter(count => count >= 6).length >= 3 && (!requireSurround || surround.every(count => count >= 6));
}

// Look along the same printed strokes for a gradual loss and recovery of ink
// contrast. Empty white boxes have no faint center stroke. Several aligned
// interruptions in separate parts of the page are needed to call a streak.
function hasWashedBand(lines, bins) {
  const lineCount = lines.length / bins;
  const tracks = Array.from({ length: 9 }, () => new Map());
  for (let line = 0; line < lineCount; line++) {
    const depth = lines.subarray(line * bins, (line + 1) * bins);
    function shoulder(from, step) {
      let transition = false;
      for (let i = from; i >= 0 && i < bins && Math.abs(i - from) < 5; i += step) {
        if (depth[i] < 8) break;
        if (depth[i] >= 145) return transition;
        if (depth[i] >= 68) transition = true;
      }
      return false;
    }
    for (let i = 0; i < bins; i++) {
      const start = i;
      while (i < bins && depth[i] >= 8 && depth[i] <= 64) i++;
      if (i - start < 2 || i - start > 12 || !shoulder(start - 1, -1) || !shoulder(i, 1)) continue;
      const center = (i + start) / (2 * bins), along = line / lineCount;
      // Test horizontal through diagonal streaks here. The transposed run covers vertical ones.
      for (let tilt = -4; tilt <= 4; tilt++) {
        const track = tracks[tilt + 4];
        const offset = Math.round(16 * (center - tilt * 0.25 * along));
        if (!track.has(offset)) track.set(offset, new Set());
        const zones = track.get(offset);
        zones.add(Math.floor(8 * along));
        if (zones.size >= 3) return true;
      }
    }
  }
  return false;
}

function printIssue(frame, [tl, tr, br, bl]) {
  const { data, width } = frame;
  const gray = i => grayAt(data, i);
  // Sample four bands and four columns inside the sheet, in native pixels.
  // Compare a single-pixel transition with the same edge over five pixels:
  // defocused strokes have broad transitions even when the rules look dark.
  // Only measure clustered strokes: an isolated sharp ruling or its intersection
  // with another line cannot establish that nearby characters are in focus.
  const tiles = Array.from({ length: 16 }, () => ({ x: { near: 0, wide: 0, n: 0 }, y: { near: 0, wide: 0, n: 0 } }));
  function repeatedInk(i, stride, sign) {
    for (const direction of [-1, 1]) {
      let crossedBack = false;
      for (let distance = 3; distance <= 27; distance += 2) {
        const j = i + direction * distance * stride;
        const edge = (gray(j + 3 * stride) - gray(j - 2 * stride)) * sign;
        if (edge < -32) crossedBack = true;
        if (crossedBack && edge > 32) return true;
      }
    }
    return false;
  }
  function accumulate(axis, i, stride, current, lines, bin) {
    const ahead = gray(i + 3 * stride), behind = gray(i - 2 * stride);
    const depth = Math.max(ahead, behind, current) - Math.min(ahead, behind, current);
    lines[bin] = Math.max(lines[bin], depth);
    const wide = ahead - behind;
    if (Math.abs(wide) < 42) return;
    if (!repeatedInk(i, stride, Math.sign(wide))) return;
    const before = current - gray(i - stride), after = gray(i + stride) - current;
    axis.near += (before * before + after * after) / 2;
    axis.wide += wide * wide;
    axis.n++;
  }
  const columns = Math.ceil(Math.max(Math.hypot(tr.x - tl.x, tr.y - tl.y), Math.hypot(br.x - bl.x, br.y - bl.y)) / 2);
  const rows = Math.ceil(Math.max(Math.hypot(bl.x - tl.x, bl.y - tl.y), Math.hypot(br.x - tr.x, br.y - tr.y)) / 2);
  const bins = 80;
  const across = new Uint8Array(rows * bins), down = new Uint8Array(columns * bins);
  for (let row = 0; row < rows; row++) {
    const v = 0.08 + 0.84 * (row + 0.5) / rows;
    const left = interpolate(tl, bl, v), right = interpolate(tr, br, v);
    for (let col = 0; col < columns; col++) {
      const u = 0.08 + 0.84 * (col + 0.5) / columns;
      const x = Math.round(left.x + (right.x - left.x) * u), y = Math.round(left.y + (right.y - left.y) * u);
      const tile = tiles[Math.floor(4 * row / rows) * 4 + Math.floor(4 * col / columns)];
      const i = (y * width + x) * 4;
      const stride = width * 4;
      const value = gray(i);
      accumulate(tile.x, i, 4, value, down, col * bins + Math.floor(row * bins / rows));
      accumulate(tile.y, i, stride, value, across, row * bins + Math.floor(col * bins / columns));
    }
  }
  if (hasWashedBand(across, bins) || hasWashedBand(down, bins)) return 'glare';
  let detailed = 0, sharp = 0;
  const rowBands = new Set(), colBands = new Set();
  for (const [index, { x, y }] of tiles.entries()) {
    if (x.n < 24 || y.n < 24) continue;
    detailed++;
    if (x.near < x.wide * 0.083 || y.near < y.wide * 0.083) continue;
    sharp++;
    rowBands.add(Math.floor(index / 4));
    colBands.add(index % 4);
  }
  return sharp >= 3 && sharp >= detailed * 0.7 && rowBands.size >= 2 && colBands.size >= 2 ? null : 'blur';
}

function scaleCorners(corners, xScale, yScale) {
  return Object.fromEntries(Object.entries(corners).map(([key, point]) =>
    [key, { x: point.x * xScale, y: point.y * yScale }]));
}

// A brighter sheet inside a monitor or dark desk mat can lose Scanic's first
// contour ranking to the surrounding rectangle. Remove that weaker edge for
// one bounded second detection; validate the result against the original.
function paperMask(frame) {
  const { data, width, height } = frame;
  const scale = Math.min(1, 480 / Math.max(width, height));
  const levels = [];
  for (let row = 0; row < 24; row++) for (let col = 0; col < 24; col++) {
    const x = Math.floor((col + 0.5) * width / 24), y = Math.floor((row + 0.5) * height / 24);
    levels.push(grayAt(data, 4 * (y * width + x)));
  }
  levels.sort((a, b) => a - b);
  const low = levels[Math.floor(levels.length * 0.1)], high = levels[Math.floor(levels.length * 0.9)];
  if (high - low < 32) return null;
  const threshold = low + 0.65 * (high - low);
  const mask = new globalThis.ImageData(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  for (let row = 0; row < mask.height; row++) {
    const y = Math.floor((row + 0.5) * height / mask.height);
    for (let col = 0; col < mask.width; col++) {
      const x = Math.floor((col + 0.5) * width / mask.width);
      const i = (row * mask.width + col) * 4;
      const value = grayAt(data, 4 * (y * width + x)) >= threshold ? 255 : 0;
      mask.data[i] = mask.data[i + 1] = mask.data[i + 2] = value;
      mask.data[i + 3] = 255;
    }
  }
  return mask;
}

async function findPage(frame, final) {
  async function candidate(input, masked) {
    const result = await scanDocument(input, { mode: 'detect', maxProcessingDimension: 480 });
    const confidence = result.confidence ?? 0;
    if (!result.success || !result.corners) return { corners: null, confidence, issue: 'edges' };
    const corners = masked ? scaleCorners(result.corners, frame.width / input.width, frame.height / input.height) : result.corners;
    const points = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
    const framing = framingIssue(points, confidence, frame.width, frame.height, final);
    if (framing === 'edges' || !paperMargins(frame, points, masked)) return { corners: null, confidence, issue: 'edges' };
    return { corners, confidence, issue: framing ?? (final ? printIssue(frame, points) : null) };
  }
  const first = await candidate(frame, false);
  if (first.issue !== 'edges') return first;
  const mask = paperMask(frame);
  return mask ? candidate(mask, true) : first;
}

globalThis.onmessage = async ({ data }) => {
  let bitmap, canvas;
  try {
    const final = data.capture instanceof globalThis.Blob;
    let frame = data;
    if (final) {
      bitmap = await globalThis.createImageBitmap(data.capture);
      canvas = new globalThis.OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      frame = context.getImageData(0, 0, bitmap.width, bitmap.height);
    }
    const { corners, confidence, issue } = await findPage(frame, final);
    // The review can use the accepted JPEG's corners at its own display scale.
    const selected = final && !issue
      ? scaleCorners(corners, 1 / frame.width, 1 / frame.height)
      : corners;
    globalThis.postMessage({ corners: selected, confidence, issue });
  } catch {
    globalThis.postMessage({ unavailable: true });
  } finally {
    bitmap?.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
};
