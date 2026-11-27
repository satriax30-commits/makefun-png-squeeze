// PNG Squeeze — a lossless PNG encoder written from scratch (Node 22, stdlib only).
//
// Strategy, per instance (1280x720 RGBA screenshot):
//   1. Decode the stored input PNG (colour type 6, unfiltered) to RGBA.
//   2. Pick the cheapest exact representation: palette (type 3 + tRNS) when the
//      image holds at most 256 colours, grey (type 0) / grey+alpha (type 4) when
//      every pixel is grey, RGB (type 2) / RGBA (type 6) otherwise, with a tRNS
//      key when the image has exactly one fully-transparent colour and every
//      other pixel is opaque. Palette order by count or by luminance.
//   3. Pick filters per row: fixed 0-4, the minimum-sum heuristic, the
//      fewest-distinct-pairs heuristic, or brute force (each filter compressed
//      by zlib after the 32 KiB written before it, smallest kept). Every
//      candidate is weighed by zlib level 6, the smallest wins, first on a tie.
//   4. Compress the filtered bytes with our own DEFLATE: optimal-parsing
//      LZ77 (hash chains, cost-model DP over literal/match choices) with
//      length-limited dynamic Huffman (max 15 bits), block
//      splitting for Huffman adaptation, iterated twice (fixed-Huffman costs,
//      then dynamic costs rebuilt from the first parse). Pure JS, no native
//      zlib in the output path, fully deterministic: no clock, no randomness,
//      every budget is a fixed amount of work, so two runs are byte-identical.
//
// Nothing here calls an external compressor. The filters, CRC-32, Adler-32,
// Huffman construction and DEFLATE bitstream are all implemented below from
// the PNG / DEFLATE specifications.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png)
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories (local runs).

import { inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32 / Adler-32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf) {
  let a = 1, b = 0;
  const n = buf.length;
  let i = 0;
  // Process in chunks so a and b stay small; 5552 is the largest chunk that
  // cannot overflow a 32-bit accumulator (the zlib bound).
  while (i < n) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decoding

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p - a < 0 ? a - p : p - a;
  const pb = p - b < 0 ? b - p : p - b;
  const pc = p - c < 0 ? c - p : p - c;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Unfilter one row (filter byte already stripped) into `out`.
function unfilterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (cur[i] + a) & 0xff;
    }
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] + (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (cur[i] + ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  // type 4: Paeth
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (cur[i] + paeth(a, b, c)) & 0xff;
  }
}

const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decode any bit-depth-8, non-interlaced PNG to RGBA. Throws on anything else.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 ||
      bytes[3] !== 71 || bytes[4] !== 13 || bytes[5] !== 10 || bytes[6] !== 26 || bytes[7] !== 10) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANS)) {
    throw new Error(`unsupported PNG (bitDepth ${bitDepth}, colourType ${colourType}, interlace ${interlace})`);
  }
  const ch = CHANS[colourType];
  const total = idat.reduce((s, d) => s + d.length, 0);
  const z = new Uint8Array(total);
  let at = 0;
  for (const d of idat) { z.set(d, at); at += d.length; }
  const raw = inflateSync(z);
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const row = new Uint8Array(stride);
  let prev = null;
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const cur = raw.subarray(rp, rp + stride);
    rp += stride;
    unfilterRow(f, cur, prev, Math.max(1, ch), row);
    prev = row.slice();
    const base = y * width * 4;
    if (colourType === 6) {
      rgba.set(row, base);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = base; x < width; x++, s += 3, d += 4) {
        rgba[d] = row[s]; rgba[d + 1] = row[s + 1]; rgba[d + 2] = row[s + 2]; rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = base; x < width; x++, d += 4) {
        const g = row[x];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = base; x < width; x++, s += 2, d += 4) {
        const g = row[s];
        rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = row[s + 1];
      }
    } else { // colour type 3: palette
      for (let x = 0, d = base; x < width; x++, d += 4) {
        const idx = row[x] * 3;
        rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2];
        rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- Image analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r * 0x1000000 + g * 0x10000 + b * 0x100 + a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: (word >>> 24) & 0xff, g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff, a: word & 0xff, word, count,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Returns the key value, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`
// ('count' or 'luminance'). Returns { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] * 0x1000000 + rgba[d + 1] * 0x10000 + rgba[d + 2] * 0x100 + rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

// The exact forms an image can be written in, each with its filter choices.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
  }
}

// Minimum-sum heuristic cost: sum of |signed byte| over the filtered row.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-pairs heuristic cost: distinct adjacent byte pairs.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------------------------------------------------------------- Filter screening

import { deflateSync } from 'node:zlib';

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filter every row of `samples` by `choice`: a fixed filter 0-4 for all rows,
// or 'minsum', 'pairs' or 'brute' per row (lowest type on a tie). Returns the
// raw filtered stream (filter byte + row, per row).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// Bytes a form's PLTE and tRNS chunks take in the file (12 bytes of length,
// type and CRC around each chunk's data).
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice with zlib level 6 and return the winner
// (smallest zlib bytes + chunk bytes, first on a tie).
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE: tables

// Length symbols 257-285: base length, extra bits. (RFC 1951.)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance symbols 0-29: base distance, extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSym(len) {
  // Length 258 is symbol 285 (0 extra bits), not 284+31: both decode to 258,
  // but 285 is the standard mapping and costs no extra bits.
  if (len === 258) return 28;
  // Smallest symbol whose range covers `len`.
  let s = 0;
  while (s < 28 && len > LEN_BASE[s] + ((1 << LEN_EXTRA[s]) - 1)) s++;
  return s;
}
function distSym(dist) {
  let s = 0;
  while (s < 29 && dist > DIST_BASE[s] + ((1 << DIST_EXTRA[s]) - 1)) s++;
  return s;
}

// Fixed-Huffman code lengths (RFC 1951): literals 0-143: 8, 144-255: 9,
// 256-279: 7, 280-287: 8; all distances: 5.
const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
FIXED_DIST_LEN.fill(5);

// Cost (in bits) of a literal/length symbol and of a distance at a given
// distance, under a set of code lengths. Length symbols include extra bits.
function litCostTable(litLen) {
  const t = new Float64Array(286);
  for (let s = 0; s < 286; s++) t[s] = litLen[s];
  return t;
}
function distCostFor(dist, distLen) {
  const s = distSym(dist);
  return distLen[s] + DIST_EXTRA[s];
}

// ---------------------------------------------------------------- DEFLATE: Huffman

// Build canonical Huffman codes from code lengths. Returns { codes, lens }.
function huffmanCodes(lens) {
  const maxBits = Math.max(...lens);
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const len = lens[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, lens };
}

// Length-limited Huffman code lengths (max `maxBits` bits). Built as an
// ordinary Huffman code — optimal whenever its longest code fits the limit,
// which is the common case here. If a code comes out too long, all
// frequencies are halved (keeping every used symbol at >= 1) and the code is
// rebuilt, bzip2-style, until it fits: every rebuild is a plain Huffman code,
// so the result is always a complete prefix code (Kraft sum exactly 1),
// which inflate requires for literal/length and code-length codes. Symbols
// with frequency 0 get length 0. The caller guarantees at least two symbols
// with frequency > 0 (a lone symbol gets length 1).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const items = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push({ f: freq[i], sym: i });
  if (items.length === 0) return lens;
  if (items.length === 1) { lens[items[0].sym] = 1; return lens; }
  let cur = items;
  for (let attempt = 0; attempt < 40; attempt++) {
    const ls = huffmanOnce(cur, n);
    let longest = 0;
    for (let i = 0; i < n; i++) if (ls[i] > longest) longest = ls[i];
    if (longest <= maxBits) return ls;
    cur = cur.map((it) => ({ f: Math.max(1, (it.f + 1) >> 1), sym: it.sym }));
  }
  // Unreachable: all frequencies at 1 give a balanced code no deeper than
  // ceil(log2(n)) <= 9. Fall back to exactly that balanced code.
  const count = items.length;
  const L = Math.ceil(Math.log2(count));
  const short = (1 << L) - count; // codes of length L-1
  const sorted = [...items].sort((a, b) => b.f - a.f || a.sym - b.sym);
  sorted.forEach((it, i) => { lens[it.sym] = i < short ? L - 1 : L; });
  return lens;
}

// One plain Huffman build over [{ f, sym }]: code lengths by tree depth.
function huffmanOnce(items, n) {
  const lens = new Uint8Array(n);
  let heap = items.map((it) => ({ w: it.f, syms: [it.sym], key: it.sym }));
  const depth = new Map(items.map((it) => [it.sym, 0]));
  while (heap.length > 1) {
    heap.sort((a, b) => a.w - b.w || a.key - b.key);
    const a = heap.shift(), b = heap.shift();
    for (const s of a.syms) depth.set(s, depth.get(s) + 1);
    for (const s of b.syms) depth.set(s, depth.get(s) + 1);
    heap.push({ w: a.w + b.w, syms: a.syms.concat(b.syms), key: Math.min(a.key, b.key) });
  }
  for (const [sym, d] of depth) lens[sym] = d;
  return lens;
}

// ---------------------------------------------------------------- DEFLATE: optimal-parsing LZ77

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_DIST = 32768;
const MAX_MATCH = 258;
const INF_COST = 1e9;

// 3-byte hash: multiplicative mix, top HASH_BITS bits.
function hash3(d, i) {
  let h = (d[i] * 0x1e35a7bd + d[i + 1] * 0x9e3779b1 + d[i + 2] * 0x85ebca6b) >>> 0;
  return ((h ^ (h >>> 15)) & HASH_MASK) >>> 0;
}

// Find the longest match at `i` (chain walk, capped), insert `i` into the
// chain, and return { len, dist, len3, dist3 } or null: (len, dist) is the
// longest match, (len3, dist3) the closest match of length >= 3 — the first
// chain entry (most recent position) that matches at least 3 bytes. The
// closest match is often far cheaper per byte than the longest one, and the
// parser below tries both distances. A match of GOOD_LEN or more ends the
// walk early: a longer match further down the chain is rarely worth it.
const GOOD_LEN = 64;

function findMatch(data, i, head, prev, chainCap) {
  const n = data.length;
  const maxLen = Math.min(MAX_MATCH, n - i);
  const h = hash3(data, i);
  let bestLen = 2, bestDist = 0;
  let len3 = 0, dist3 = 0;
  let cand = head[h];
  let chain = 0;
  while (cand >= 0 && chain < chainCap) {
    const dist = i - cand;
    if (dist > MAX_DIST) break;
    let len;
    if (dist3 === 0 && chain < 8) {
      // Exact length for the closest-match search (first few candidates).
      len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len >= 3) { len3 = len; dist3 = dist; }
    } else if (bestLen < maxLen && data[cand + bestLen] !== data[i + bestLen]) {
      // If the byte that would extend the current best differs, this
      // candidate cannot beat it; skip the full compare.
      cand = prev[cand]; chain++;
      continue;
    } else {
      len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
    }
    if (len > bestLen) {
      bestLen = len; bestDist = dist;
      if (len >= maxLen || len >= GOOD_LEN) break;
    }
    cand = prev[cand];
    chain++;
  }
  prev[i] = head[h];
  head[h] = i;
  return bestLen >= 3 ? { len: bestLen, dist: bestDist, len3, dist3 } : null;
}

// Optimal-parse the stream under a cost model (litLen/distLen code lengths):
// at each position choose the cheapest of a literal or a match, where a match
// may use any length 3..min(L,8) or the full longest length L at the best
// distance found. Returns tokens { sym, len, dist, count } where sym is a
// literal byte (0-255) or a length symbol (257-285), len the match length
// (0 for literals), dist the match distance (0 for literals).
function parseDeflate(data, litLen, distLen, chainCap) {
  const n = data.length;
  const lenCost = new Int32Array(MAX_MATCH + 1);
  for (let l = 3; l <= MAX_MATCH; l++) {
    const s = lenSym(l);
    lenCost[l] = litLen[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Int32Array(MAX_DIST + 1);
  for (let d = 1; d <= MAX_DIST; d++) {
    const s = distSym(d);
    distCost[d] = distLen[s] + DIST_EXTRA[s];
  }
  const cost = new Int32Array(n + 1);
  cost.fill(INF_COST);
  cost[0] = 0;
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const litC = ci + litLen[data[i]];
    if (litC < cost[i + 1]) { cost[i + 1] = litC; choiceLen[i + 1] = 0; }
    if (i + 3 > n) continue;
    const m = findMatch(data, i, head, prev, chainCap);
    if (!m) continue;
    // Try a match at each distance found: the longest match's distance and
    // the closest match's distance (when they differ). For each, try every
    // short length up to 8 plus the full length: short matches align the
    // parse, long ones cover ground.
    const relax = (len, dist) => {
      const dc = distCost[dist];
      const short = Math.min(len, 8);
      for (let l = 3; l <= short; l++) {
        const nc = ci + lenCost[l] + dc;
        if (nc < cost[i + l]) { cost[i + l] = nc; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
      }
      // Intermediate lengths align the parse when the full match is long
      // but a shorter one lands the next position on a better match.
      for (const l of [16, 32, 64]) {
        if (len > l) {
          const nc = ci + lenCost[l] + dc;
          if (nc < cost[i + l]) { cost[i + l] = nc; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
        }
      }
      if (len > 8) {
        const nc = ci + lenCost[len] + dc;
        if (nc < cost[i + len]) { cost[i + len] = nc; choiceLen[i + len] = len; choiceDist[i + len] = dist; }
      }
    };
    relax(m.len, m.dist);
    if (m.dist3 !== 0 && m.dist3 !== m.dist) relax(m.len3, m.dist3);
  }
  let count = 0;
  for (let j = n; j > 0;) {
    const l = choiceLen[j];
    j -= l === 0 ? 1 : l;
    count++;
  }
  const sym = new Uint16Array(count);
  const tlen = new Uint16Array(count);
  const tdist = new Int32Array(count);
  let idx = count - 1;
  for (let j = n; j > 0;) {
    const l = choiceLen[j];
    if (l === 0) {
      sym[idx] = data[j - 1]; tlen[idx] = 0; tdist[idx] = 0;
      j--; idx--;
    } else {
      sym[idx] = 257 + lenSym(l); tlen[idx] = l; tdist[idx] = choiceDist[j];
      j -= l; idx--;
    }
  }
  return { sym, len: tlen, dist: tdist, count };
}

// Frequencies of a token range, then length-limited Huffman lengths for the
// whole token stream (used to rebuild the cost model between parses).
function globalLengths(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < tokens.count; i++) {
    if (tokens.len[i] === 0) litFreq[tokens.sym[i]]++;
    else {
      litFreq[tokens.sym[i]]++;
      distFreq[distSym(tokens.dist[i])]++;
    }
  }
  litFreq[256]++;
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { anyDist = true; break; }
  if (!anyDist) { distFreq[0] = 1; distFreq[1] = 1; }
  return [huffmanLengths(litFreq, 15), huffmanLengths(distFreq, 15)];
}

// ---------------------------------------------------------------- DEFLATE: bit writer

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >>> i) & 1); }
  return r;
}

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(1024, cap));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  // Write the low `len` bits of `value`, least-significant bit first.
  writeBits(value, len) {
    if (len === 0) return;
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code (stored MSB-first): reverse it, then write LSB-first.
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  align() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------- DEFLATE: block emission

const BLOCK_BYTES = 131072;
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Split tokens into blocks of about BLOCK_BYTES of input each. Returns
// [{ tokStart, tokEnd, byteStart, byteEnd }].
function splitBlocks(tokens) {
  const blocks = [];
  let start = 0, bytes = 0, byteStart = 0;
  for (let i = 0; i < tokens.count; i++) {
    const b = tokens.len[i] === 0 ? 1 : tokens.len[i];
    bytes += b;
    if (bytes >= BLOCK_BYTES && i + 1 < tokens.count) {
      blocks.push({ tokStart: start, tokEnd: i + 1, byteStart, byteEnd: byteStart + bytes });
      start = i + 1; byteStart += bytes; bytes = 0;
    }
  }
  blocks.push({ tokStart: start, tokEnd: tokens.count, byteStart, byteEnd: byteStart + bytes });
  return blocks;
}

// Frequencies of a token range (end-of-block included in the literal counts).
function blockFreqs(tokens, b) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = b.tokStart; i < b.tokEnd; i++) {
    if (tokens.len[i] === 0) litFreq[tokens.sym[i]]++;
    else {
      litFreq[tokens.sym[i]]++;
      distFreq[distSym(tokens.dist[i])]++;
    }
  }
  litFreq[256]++;
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { anyDist = true; break; }
  if (!anyDist) { distFreq[0] = 1; distFreq[1] = 1; }
  return [litFreq, distFreq];
}

// Cost in bits of the tokens under given code lengths (data only, no header).
function tokensBits(tokens, b, litLen, distLen) {
  let bits = litLen[256];
  for (let i = b.tokStart; i < b.tokEnd; i++) {
    if (tokens.len[i] === 0) bits += litLen[tokens.sym[i]];
    else {
      const s = tokens.sym[i] - 257;
      bits += litLen[tokens.sym[i]] + LEN_EXTRA[s];
      const d = distSym(tokens.dist[i]);
      bits += distLen[d] + DIST_EXTRA[d];
    }
  }
  return bits;
}

// RLE-encode a code-length sequence into (symbol, extraValue, extraBits).
function rleCodeLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        out.push([18, take - 11, 7]);
        r -= take;
      }
      if (r >= 3) out.push([17, r - 3, 3]);
      else for (let k = 0; k < r; k++) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        out.push([16, take - 3, 2]);
        r -= take;
      }
      for (let k = 0; k < r; k++) out.push([v, 0, 0]);
    }
    i += run;
  }
  return out;
}

// Emit one block; pick the smallest of dynamic, fixed and stored encodings.
function emitBlock(bw, tokens, b, data, isLast) {
  const [litFreq, distFreq] = blockFreqs(tokens, b);
  const litLens = huffmanLengths(litFreq, 15);
  const distLens = huffmanLengths(distFreq, 15);
  // Trim trailing zero-length codes (HLIT >= 257, HDIST >= 1). The scan must
  // start at the top symbol: length symbols run to 285, distances to 29.
  let hlit = 285;
  while (hlit > 256 && litLens[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLens[hdist] === 0) hdist--;
  const hlitCount = hlit + 1, hdistCount = hdist + 1;
  // Dynamic header: code-length sequence + its RLE + its Huffman.
  const seq = new Uint8Array(hlitCount + hdistCount);
  seq.set(litLens.subarray(0, hlitCount), 0);
  seq.set(distLens.subarray(0, hdistCount), hlitCount);
  const rle = rleCodeLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  // A code-length code with a single symbol is incomplete (Kraft 1/2) and
  // inflate rejects it: pad a dummy second symbol when needed.
  let clNonzero = 0;
  for (let i = 0; i < 19; i++) if (clFreq[i] > 0) clNonzero++;
  if (clNonzero < 2) {
    for (let i = 0; i < 19; i++) if (clFreq[i] === 0) { clFreq[i] = 1; break; }
  }
  const clLensFull = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLensFull[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  }
  let headerBits = 5 + 5 + 4 + hclen * 3;
  for (const [s, , eb] of rle) headerBits += clLensFull[s] + eb;
  const dynBits = 3 + headerBits + tokensBits(tokens, b, litLens, distLens);
  const fixedBits = 3 + tokensBits(tokens, b, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const byteLen = b.byteEnd - b.byteStart;
  const storedBits = 3 + 7 + 32 * Math.ceil(byteLen / 65535) + byteLen * 8;
  if (storedBits <= dynBits && storedBits <= fixedBits) {
    // Stored blocks, split at 65535 bytes.
    let off = b.byteStart;
    let remaining = byteLen;
    while (remaining > 0) {
      const take = Math.min(remaining, 65535);
      const last = remaining === take && isLast;
      bw.writeBits(last ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.align();
      bw.ensure(4 + take);
      bw.buf[bw.pos++] = take & 0xff;
      bw.buf[bw.pos++] = (take >>> 8) & 0xff;
      const nlen = (~take) & 0xffff;
      bw.buf[bw.pos++] = nlen & 0xff;
      bw.buf[bw.pos++] = (nlen >>> 8) & 0xff;
      bw.buf.set(data.subarray(off, off + take), bw.pos);
      bw.pos += take;
      off += take;
      remaining -= take;
    }
    return;
  }
  if (dynBits < fixedBits) {
    const cl = huffmanCodes(clLensFull);
    const lit = huffmanCodes(litLens);
    const dist = huffmanCodes(distLens);
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(2, 2);
    bw.writeBits(hlitCount - 257, 5);
    bw.writeBits(hdistCount - 1, 5);
    bw.writeBits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.writeBits(clLensFull[CL_ORDER[i]], 3);
    for (const [s, ev, eb] of rle) {
      bw.writeCode(cl.codes[s], clLensFull[s]);
      if (eb > 0) bw.writeBits(ev, eb);
    }
    for (let i = b.tokStart; i < b.tokEnd; i++) {
      if (tokens.len[i] === 0) {
        bw.writeCode(lit.codes[tokens.sym[i]], litLens[tokens.sym[i]]);
      } else {
        const s = tokens.sym[i] - 257;
        bw.writeCode(lit.codes[tokens.sym[i]], litLens[tokens.sym[i]]);
        if (LEN_EXTRA[s] > 0) bw.writeBits(tokens.len[i] - LEN_BASE[s], LEN_EXTRA[s]);
        const d = distSym(tokens.dist[i]);
        bw.writeCode(dist.codes[d], distLens[d]);
        if (DIST_EXTRA[d] > 0) bw.writeBits(tokens.dist[i] - DIST_BASE[d], DIST_EXTRA[d]);
      }
    }
    bw.writeCode(lit.codes[256], litLens[256]);
  } else {
    const lit = huffmanCodes(FIXED_LIT_LEN);
    const dist = huffmanCodes(FIXED_DIST_LEN);
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    for (let i = b.tokStart; i < b.tokEnd; i++) {
      if (tokens.len[i] === 0) {
        bw.writeCode(lit.codes[tokens.sym[i]], FIXED_LIT_LEN[tokens.sym[i]]);
      } else {
        const s = tokens.sym[i] - 257;
        bw.writeCode(lit.codes[tokens.sym[i]], FIXED_LIT_LEN[tokens.sym[i]]);
        if (LEN_EXTRA[s] > 0) bw.writeBits(tokens.len[i] - LEN_BASE[s], LEN_EXTRA[s]);
        const d = distSym(tokens.dist[i]);
        bw.writeCode(dist.codes[d], FIXED_DIST_LEN[d]);
        if (DIST_EXTRA[d] > 0) bw.writeBits(tokens.dist[i] - DIST_BASE[d], DIST_EXTRA[d]);
      }
    }
    bw.writeCode(lit.codes[256], FIXED_LIT_LEN[256]);
  }
}

// The full zlib stream of `data`: two optimal-parse passes (fixed costs with
// a short chain cap, just to estimate frequencies, then dynamic costs with a
// longer chain cap), block-split emission, 0x78 0x9C header, Adler-32.
function deflate(data) {
  let tokens = parseDeflate(data, FIXED_LIT_LEN, FIXED_DIST_LEN, 32);
  const [litLen, distLen] = globalLengths(tokens);
  tokens = parseDeflate(data, litLen, distLen, 256);
  const blocks = splitBlocks(tokens);
  const bw = new BitWriter(data.length + 1024);
  blocks.forEach((b, i) => emitBlock(bw, tokens, b, data, i === blocks.length - 1));
  bw.align();
  const stream = bw.bytes();
  const out = new Uint8Array(2 + stream.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(stream, 2);
  const ad = adler32(data);
  out[2 + stream.length] = (ad >>> 24) & 0xff;
  out[3 + stream.length] = (ad >>> 16) & 0xff;
  out[4 + stream.length] = (ad >>> 8) & 0xff;
  out[5 + stream.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- PNG assembly

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const parts = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = 8 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  // PNG signature.
  out[0] = 137; out[1] = 80; out[2] = 78; out[3] = 71;
  out[4] = 13; out[5] = 10; out[6] = 26; out[7] = 10;
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------------------------------------------------------------- Main

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const idat = deflate(best.data);
  const png = pngOfForm(image.width, image.height, best.form, idat);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
