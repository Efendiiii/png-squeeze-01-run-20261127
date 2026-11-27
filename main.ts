// PNG Squeeze — lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy: decode the stored input PNG, pick the smallest exact representation
// (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key where it applies),
// choose per-row PNG filters with cheap heuristics (minimum signed sum and
// fewest distinct byte pairs, plus fixed filters), then compress the filtered
// data with zlib level 9, trying both a plain stream and block-split streams
// (a sync flush every N rows gives each block its own Huffman tables, which
// pays on heterogeneous screenshots). Every candidate is weighed by its real
// byte size; the smallest wins. Fully deterministic: no clock, no nondeterminism.
//
// Input:  /input/<id>/image.png  (or $MAKEFUN_INPUT_DIR)
// Output: /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR)
// Run:    node main.ts   (Node 22, built-ins only)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflateRaw, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG out
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- PNG in
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { ended = true; break; }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error(`bad filter ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    // Defensive: a short tRNS used to read undefined bytes (coerced to 0),
    // silently keying transparency on the wrong colour. Per spec it is 6 bytes.
    if (trns !== null && trns.length < 6) throw new Error(`short tRNS (${trns.length} bytes, need 6)`);
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    // Defensive: same short-tRNS trap as colour type 2; per spec it is 2 bytes.
    if (trns !== null && trns.length < 2) throw new Error(`short tRNS (${trns.length} bytes, need 2)`);
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Defensive: a palette image without PLTE, or a palette index beyond the
    // palette, used to fail silently (TypeError on null, or undefined bytes
    // coerced to 0) and corrupt pixels in a way verifyExact cannot catch,
    // because it compares against the same mis-decoded RGBA. Reject loudly.
    if (palette === null) throw new Error('missing PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range (${entries} entries)`);
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
// The one fully-transparent value the image may key by tRNS (alpha channel dropped).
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
function paletteForm(rgba, colours, order) {
  // Luminance is a pure function of the colour, so compute it once per entry
  // instead of re-evaluating it on every sort comparison (O(log n) times each).
  const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  for (const c of colours) c.lum = lumOf(c);
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return x.lum - y.lum || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute-lite'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute-lite'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
// Cost of one filtered byte under the signed-sum heuristic: distance from
// zero on the signed byte circle (v<128 ? v : 256-v), precomputed once so
// the per-row scan is a table lookup instead of a branch per byte.
const SIGNED_COST = (() => {
  const t = new Uint16Array(256);
  for (let v = 0; v < 256; v++) t[v] = v < 128 ? v : 256 - v;
  return t;
})();
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += SIGNED_COST[row[i]];
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
// Filtered data for one form + one filter choice. 'brute-lite' scores each row's
// five filters by a real zlib run at level 1 over the row, with the previous
// 32 KiB as dictionary — close to true deflate cost, far cheaper than level 4.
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        // 'brute-lite' weighs rows at level 1 (screening); 'brute' at level 4
        // (kit-style refinement, only ever run on the winning form).
        const level = choice === 'brute' ? 4 : 1;
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(trial[t], before.length === 0
          ? { level, memLevel: 9 }
          : { level, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- deflate
const SCREEN = { level: 6, memLevel: 8, strategy: 0 };
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
// One zlib stream for `data`, with a sync flush every `rowsPerChunk` rows
// (rowsPerChunk 0 = no flush, plain stream). Each flush starts a new deflate
// block with fresh Huffman tables for the rows that follow.
function chunkedDeflate(data, rowLen, height, rowsPerChunk, level, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflateRaw({ level, memLevel: 9, strategy });
    const out = [];
    d.on('data', (c) => out.push(c));
    d.on('error', reject);
    d.on('end', () => {
      const raw = Buffer.concat(out);
      const z = Buffer.alloc(2 + raw.length + 4);
      z[0] = 0x78; z[1] = 0xda;
      raw.copy(z, 2);
      z.writeUInt32BE(adler32(data), 2 + raw.length);
      resolve(z);
    });
    if (rowsPerChunk <= 0) { d.end(data); return; }
    let i = 0;
    const step = () => {
      if (i >= height) { d.end(); return; }
      const n = Math.min(rowsPerChunk, height - i);
      d.write(data.subarray(i * rowLen, (i + n) * rowLen));
      i += n;
      if (i < height) d.flush(constants.Z_SYNC_FLUSH, step);
      else d.end();
    };
    step();
  });
}

// ---------------------------------------------------------------- per image
// Final encode of one filtered candidate. The variant budget is tiered by the
// winner's level-6 size: level-9 deflate on noisy photo-heavy data is several
// times slower per byte, so big images try fewer variants. Which variants ever
// won is measured (proto2/3 + sweeps): rows180 only ever won on small flat
// images, rows45F never won as a final, plain L9m8 never won as a final, while
// rows20F won the big photo image (practice i006) and rows90 is a common winner.
// Tier A (<=70K): all 8 variants. Tier B (<=160K): 6. Tier C (>160K): 3.
async function finalEncode(data, form, width, height, l6bytes) {
  const rowLen = width * form.bpp + 1;
  const overhead = chunkBytes(form) + 57; // sig + IHDR + IDAT + IEND chunks
  let bestFile = null;
  const plains = l6bytes > 160000
    ? [{ level: 9, memLevel: 9 }]
    : [{ level: 9, memLevel: 9 }, { level: 9, memLevel: 8 }];
  for (const opts of plains) {
    const file = pngOfForm(width, height, form, new Uint8Array(deflateSync(data, opts)));
    if (bestFile === null || file.length < bestFile.length) bestFile = file;
  }
  const chunked = l6bytes <= 70000
    ? [[180, 0], [90, 0], [45, 0], [20, 0], [45, constants.Z_FILTERED], [20, constants.Z_FILTERED]]
    : l6bytes <= 160000
      ? [[90, 0], [45, 0], [20, 0], [20, constants.Z_FILTERED]]
      : [[90, 0], [20, constants.Z_FILTERED]];
  for (const [rpc, strategy] of chunked) {
    const t = await chunkedDeflate(data, rowLen, height, rpc, 9, strategy);
    const file = pngOfForm(width, height, form, new Uint8Array(t));
    if (file.length < bestFile.length) bestFile = file;
  }
  return bestFile;
}

async function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every form x filter choice at level 6; keep the ranked list.
  // Pass 1 skips 'brute-lite' (the expensive per-row level-1 deflate). If the
  // pass-1 winner is large (tier C, noisy photo data), brute-lite is skipped
  // outright: on such data it never won in any measurement, and it costs
  // ~1s per image. Otherwise pass 2 adds brute-lite and re-ranks.
  const ranked = [];
  const screenForm = (form, choices) => {
    const overhead = chunkBytes(form);
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      ranked.push({ form, data, bytes: z.length + overhead });
    }
  };
  for (const form of forms) screenForm(form, form.filters.filter((c) => c !== 'brute-lite'));
  ranked.sort((a, b) => a.bytes - b.bytes);
  if (ranked[0].bytes <= 160000) {
    for (const form of forms) {
      if (form.filters.includes('brute-lite')) screenForm(form, ['brute-lite']);
    }
    ranked.sort((a, b) => a.bytes - b.bytes);
  }
  const best = ranked[0];
  let bestFile = await finalEncode(best.data, best.form, width, height, best.bytes);
  // Runner-up: a second filter choice for the same form whose level-6 size is
  // within 2% of the winner's sometimes wins after block-split encoding
  // (practice i003: pairs beats brute-lite by 269 bytes). Bounded to one.
  const second = ranked.find((c) => c.form === best.form && c.data !== best.data && c.bytes <= best.bytes * 1.02);
  if (second !== undefined && best.bytes <= 160000) {
    const file = await finalEncode(second.data, second.form, width, height, second.bytes);
    if (file.length < bestFile.length) bestFile = file;
  }
  // Level-4 brute refinement of the winning GREY form only (colour type 0):
  // measured -276 bytes on practice i004, but on RGB/RGBA forms it costs a
  // full extra final encode each for no measured gain, and on palettes it is
  // worse than the screen winner on every practice image.
  if (best.form.colourType === 0 && best.bytes <= 160000) {
    const bruteData = filtered(best.form.samples, width, height, best.form.bpp, 'brute');
    const file = await finalEncode(bruteData, best.form, width, height, best.bytes);
    if (file.length < bestFile.length) bestFile = file;
  }
  return bestFile;
}

// ---------------------------------------------------------------- main
// G6: verify every output decodes back to the exact input RGBA before writing.
function verifyExact(file, image) {
  const back = decodePng(new Uint8Array(file));
  if (back.width !== image.width || back.height !== image.height) throw new Error('verify: size mismatch');
  const a = back.rgba, b = image.rgba;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) throw new Error(`verify: pixel differs at byte ${i}`);
}
async function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    const file = await encodeImage(image.rgba, image.width, image.height);
    verifyExact(file, image);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), file);
  }
}
main();
