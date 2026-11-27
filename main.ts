// png-squeeze v2: tulis ulang screenshot 1280x720 RGBA sebagai PNG lossless sekecil mungkin.
// Strategi: decode PNG sendiri -> kurangi colour type (palette terurut / grey / RGB / RGBA)
// -> beberapa kandidat filter (5 fixed + adaptif MSAD + adaptif entropi), semuanya
// di-deflate langsung dengan zlib level 9 (memLevel 9 dan 8) lalu dibandingkan, plus
// deflate optimal-parse sendiri (lazy matching ala zlib + Huffman optimal per blok)
// pada kandidat terbaik, pilih file terkecil. Deterministik: tanpa jam, tanpa random, tanpa sumber variasi dari environment
// (env hanya memilih direktori input/output untuk pengujian lokal; grader memakai
// default /input dan /output). Node 22, hanya modul bawaan. Erasable TypeScript saja.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { inflateSync, deflateSync } from "node:zlib";
import { join } from "node:path";

const IDS: string[] = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];
const INPUT_DIR: string = process.env.PNG_INPUT_DIR || "/input";
const OUTPUT_DIR: string = process.env.PNG_OUTPUT_DIR || "/output";

// ---------------- CRC32 (polinomial 0xEDB88320, tabel standar) ----------------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------- Decode PNG ----------------
type DecodedImage = { width: number; height: number; rgba: Buffer };

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p - a < 0 ? a - p : p - a;
  const pb = p - b < 0 ? b - p : p - b;
  const pc = p - c < 0 ? c - p : p - c;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Kembalikan baris mentah (unfiltered) dari data hasil inflate, ditulis in-place.
function unfilterInPlace(raw: Buffer, width: number, height: number, bpp: number): void {
  const stride = width * bpp;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const f = raw[base];
    const row = raw.subarray(base + 1, base + 1 + stride);
    if (f === 1) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + a) & 255;
      }
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) row[i] = (row[i] + prev[i]) & 255;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((a + prev[i]) >> 1)) & 255;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        row[i] = (row[i] + paethPredictor(a, b, c)) & 255;
      }
    } else if (f !== 0) {
      throw new Error("filter tidak dikenal: " + f);
    }
    prev.set(row);
  }
}

function decodePng(buf: Buffer): DecodedImage {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("bukan file PNG");
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      plte = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idatParts.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("bit depth / interlace tidak didukung");
  const bppIn = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
    throw new Error("colour type tidak didukung: " + colorType);
  }
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * bppIn;
  if (raw.length !== height * (stride + 1)) throw new Error("panjang data inflate tidak cocok");
  unfilterInPlace(raw, width, height, bppIn);
  // Kembangkan ke RGBA penuh (selalu 4 byte/piksel), pertahankan warna piksel transparan.
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dstRow = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    if (colorType === 6) {
      dstRow.set(srcRow);
    } else if (colorType === 2) {
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        dstRow[o] = srcRow[x * 3];
        dstRow[o + 1] = srcRow[x * 3 + 1];
        dstRow[o + 2] = srcRow[x * 3 + 2];
        dstRow[o + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        const g = srcRow[x];
        dstRow[o] = g; dstRow[o + 1] = g; dstRow[o + 2] = g; dstRow[o + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        const g = srcRow[x * 2];
        dstRow[o] = g; dstRow[o + 1] = g; dstRow[o + 2] = g; dstRow[o + 3] = srcRow[x * 2 + 1];
      }
    } else {
      // colour type 3: indeks palette; alpha dari tRNS (default 255).
      if (!plte) throw new Error("palette hilang");
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        const idx = srcRow[x];
        dstRow[o] = plte[idx * 3];
        dstRow[o + 1] = plte[idx * 3 + 1];
        dstRow[o + 2] = plte[idx * 3 + 2];
        dstRow[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------- Analisis gambar ----------------
type Analysis = {
  uniqueCount: number; // jumlah warna RGBA berbeda, dibatasi 257 (cukup untuk keputusan palette)
  allGrey: boolean;
  allOpaque: boolean;
  firstSeen: number[]; // kunci warna RGBA sesuai urutan kemunculan (bila <= 256 warna)
};

function analyze(rgba: Buffer): Analysis {
  const seen = new Map<number, number>();
  const firstSeen: number[] = [];
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) {
        seen.set(key, firstSeen.length);
        firstSeen.push(key);
      }
    }
  }
  return { uniqueCount: seen.size, allGrey, allOpaque, firstSeen };
}

// ---------------- Konversi ke format piksel target ----------------
type Converted = {
  data: Buffer; // piksel terkemas, tanpa byte filter, bppOut byte/piksel
  bppOut: number;
  colorType: number;
  palette: Buffer | null; // triple RGB, hanya untuk colour type 3
  trns: Buffer | null; // alpha per entri palette, hanya bila ada alpha < 255
};

// Urutan keputusan: gambar grey yang opaque selalu lebih hemat sebagai grey (type 0,
// 1 byte/piksel tanpa overhead palette) daripada palette; gambar grey ber-alpha yang
// warnanya <= 256 lebih hemat sebagai palette (1 byte/piksel) daripada grey+alpha
// (2 byte/piksel). Palette diurutkan menurut luminance supaya indeks yang berdekatan
// mewakili warna yang berdekatan — filter bekerja jauh lebih baik daripada urutan
// kemunculan acak.
function convert(rgba: Buffer, width: number, height: number, an: Analysis): Converted {
  const n = width * height;
  if (an.allGrey && an.allOpaque) {
    const data = Buffer.alloc(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) data[i] = rgba[p];
    return { data, bppOut: 1, colorType: 0, palette: null, trns: null };
  }
  if (an.uniqueCount <= 256) {
    // Palette: 1 byte/piksel. Entri palette menyimpan RGBA persis, jadi warna
    // piksel yang sepenuhnya transparan tetap dipertahankan lewat tRNS.
    const sorted = an.firstSeen.slice().sort((x, y) => {
      const lx = ((x >> 24) & 255) * 299 + ((x >> 16) & 255) * 587 + ((x >> 8) & 255) * 114;
      const ly = ((y >> 24) & 255) * 299 + ((y >> 16) & 255) * 587 + ((y >> 8) & 255) * 114;
      return lx - ly || x - y;
    });
    const palette = Buffer.alloc(sorted.length * 3);
    const trnsFull = Buffer.alloc(sorted.length);
    let needTrns = false;
    let lastNonOpaque = -1;
    for (let k = 0; k < sorted.length; k++) {
      const key = sorted[k];
      const r = (key >> 24) & 255;
      const g = (key >> 16) & 255;
      const b = (key >> 8) & 255;
      const a = key & 255;
      palette[k * 3] = r;
      palette[k * 3 + 1] = g;
      palette[k * 3 + 2] = b;
      trnsFull[k] = a;
      if (a !== 255) { needTrns = true; lastNonOpaque = k; }
    }
    const indexOf = new Map<number, number>();
    for (let k = 0; k < sorted.length; k++) indexOf.set(sorted[k], k);
    const data = Buffer.alloc(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const key = (rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3];
      data[i] = indexOf.get(key) as number;
    }
    const trns = needTrns ? Buffer.from(trnsFull.subarray(0, lastNonOpaque + 1)) : null;
    return { data, bppOut: 1, colorType: 3, palette, trns };
  }
  if (an.allGrey) {
    const data = Buffer.alloc(n * 2);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      data[i * 2] = rgba[p];
      data[i * 2 + 1] = rgba[p + 3];
    }
    return { data, bppOut: 2, colorType: 4, palette: null, trns: null };
  }
  if (an.allOpaque) {
    const data = Buffer.alloc(n * 3);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      data[i * 3] = rgba[p];
      data[i * 3 + 1] = rgba[p + 1];
      data[i * 3 + 2] = rgba[p + 2];
    }
    return { data, bppOut: 3, colorType: 2, palette: null, trns: null };
  }
  return { data: Buffer.from(rgba), bppOut: 4, colorType: 6, palette: null, trns: null };
}

// ---------------- Filter per baris ----------------
// Terapkan satu filter PNG ke satu baris mentah. dst harus sepanjang row.
function applyFilter(f: number, row: Buffer, prev: Buffer, bpp: number, dst: Buffer): void {
  const len = row.length;
  if (f === 0) {
    dst.set(row);
    return;
  }
  if (f === 1) {
    for (let i = 0; i < len; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      dst[i] = (row[i] - a) & 255;
    }
  } else if (f === 2) {
    for (let i = 0; i < len; i++) dst[i] = (row[i] - prev[i]) & 255;
  } else if (f === 3) {
    for (let i = 0; i < len; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      dst[i] = (row[i] - ((a + prev[i]) >> 1)) & 255;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      dst[i] = (row[i] - paethPredictor(a, b, c)) & 255;
    }
  }
}

// Biaya baris terfilter: jumlah nilai absolut byte sebagai signed (heuristik MSAD).
function msadCost(filtered: Buffer): number {
  const s8 = new Int8Array(filtered.buffer, filtered.byteOffset, filtered.length);
  let sum = 0;
  for (let i = 0; i < s8.length; i++) {
    const v = s8[i];
    sum += v < 0 ? -v : v;
  }
  return sum;
}

// Biaya entropi: jumlah -log2((count+1)/(n+256)) per byte; mendekati biaya Huffman.
const ENT_HIST = new Uint32Array(256);
function entropyCost(filtered: Buffer): number {
  ENT_HIST.fill(0);
  for (let i = 0; i < filtered.length; i++) ENT_HIST[filtered[i]]++;
  const n = filtered.length;
  let c = 0;
  for (let v = 0; v < 256; v++) {
    if (ENT_HIST[v]) c += ENT_HIST[v] * Math.log2((n + 256) / (ENT_HIST[v] + 1));
  }
  return c;
}

type FilteredImage = { out: Buffer; cost: number };

// mode: angka 0..4 = filter itu untuk semua baris; "msad" = per baris pilih filter
// dengan biaya MSAD terkecil; "ent" = per baris pilih filter dengan biaya entropi terkecil.
function filterImage(data: Buffer, width: number, height: number, bpp: number, mode: number | string): FilteredImage {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const prev = Buffer.alloc(stride);
  const scratch = Buffer.alloc(stride);
  const best = Buffer.alloc(stride);
  let totalCost = 0;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const dstRow = out.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    if (typeof mode === "number") {
      applyFilter(mode, row, prev, bpp, dstRow);
      out[y * (stride + 1)] = mode;
      totalCost += msadCost(dstRow);
    } else {
      let bestF = 0;
      let bestCost = Infinity;
      for (let f = 0; f <= 4; f++) {
        applyFilter(f, row, prev, bpp, scratch);
        const c = mode === "msad" ? msadCost(scratch) : entropyCost(scratch);
        if (c < bestCost) {
          bestCost = c;
          bestF = f;
          best.set(scratch);
        }
      }
      dstRow.set(best);
      out[y * (stride + 1)] = bestF;
      totalCost += bestCost;
    }
    prev.set(row);
  }
  return { out, cost: totalCost };
}

// ---------------- Deflate optimal-parse (ditulis dari pengetahuan format DEFLATE) ----------------
// Token: <256 = literal; 256 = end-of-block; >=257: 257 + (len-3)*32768 + (dist-1).
const LEN_BASE: number[] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE: number[] = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA: number[] = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE: Uint8Array = (() => {
  const t = new Uint8Array(259);
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c];
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    for (let l = base; l < next; l++) t[l] = c;
  }
  return t;
})();
const LEN_EXT: Uint8Array = (() => {
  const t = new Uint8Array(259);
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c];
    const next = c === 28 ? 259 : LEN_BASE[c + 1];
    for (let l = base; l < next; l++) t[l] = LEN_EXTRA[c];
  }
  return t;
})();
const DIST_CODE: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) t[d] = c;
  }
  return t;
})();
const DIST_EXT: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) t[d] = DIST_EXTRA[c];
  }
  return t;
})();
const FIXED_LITLEN: Uint8Array = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 288; i++) t[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return t;
})();
const FIXED_DIST: Uint8Array = new Uint8Array(30).fill(5);

// Huffman length-limited (package-merge): panjang kode <= maxLen, Kraft == 1.
function lengthLimitedLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return new Uint8Array(n);
  if (used.length === 1) {
    const out = new Uint8Array(n);
    out[used[0]] = 1;
    return out;
  }
  type Pkg = { w: number; syms: number[] };
  const lists: Pkg[][] = [used.map((s) => ({ w: freq[s], syms: [s] }))];
  for (let round = 1; round < maxLen; round++) {
    const prev = lists[round - 1].slice().sort((a, b) => a.w - b.w);
    const packaged: Pkg[] = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ w: prev[i].w + prev[i + 1].w, syms: prev[i].syms.concat(prev[i + 1].syms) });
    }
    if (prev.length % 2 === 1) packaged.push(prev[prev.length - 1]);
    const merged = packaged.concat(used.map((s) => ({ w: freq[s], syms: [s] })));
    merged.sort((a, b) => a.w - b.w);
    lists.push(merged);
  }
  const finalList = lists[maxLen - 1];
  const take = Math.min(2 * used.length - 2, finalList.length);
  const lengths = new Uint8Array(n);
  for (let i = 0; i < take; i++) {
    for (const s of finalList[i].syms) lengths[s]++;
  }
  return lengths;
}

// Kode kanonik dari panjang kode.
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) codes[s] = nextCode[l]++;
  }
  return codes;
}

// Penulis bit: field multi-bit ditulis LSB-first, kode Huffman MSB-first.
class BitWriter {
  buf: Uint8Array;
  pos: number;
  bitBuf: number;
  bitCnt: number;
  constructor(cap: number) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow(): void {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  writeBits(value: number, count: number): void {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 255;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeBitsRev(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.writeBits((value >> i) & 1, 1);
  }
  align(): void {
    if (this.bitCnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 255;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// Pencari match LZ77: tabel hash 3 byte + rantai (seperti zlib).
class Matcher {
  d: Buffer;
  n: number;
  maxChain: number;
  niceLen: number;
  head: Int32Array;
  prev: Int32Array;
  maxInserted: number;
  constructor(data: Buffer, maxChain: number, niceLen: number) {
    this.d = data;
    this.n = data.length;
    this.maxChain = maxChain;
    this.niceLen = niceLen;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
    this.maxInserted = -1;
  }
  hashAt(i: number): number {
    const v = (this.d[i] << 16) | (this.d[i + 1] << 8) | this.d[i + 2];
    return (Math.imul(v, 0x9e3779b1) >>> 17) & 0x7fff;
  }
  insert(i: number): void {
    if (i + 2 >= this.n) return;
    if (i <= this.maxInserted) return;
    this.maxInserted = i;
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  find(pos: number, maxLen: number): number[] {
    const d = this.d;
    const n = this.n;
    if (pos + 3 > n) return [0, 0];
    const h = this.hashAt(pos);
    let cand = this.head[h];
    if (cand === pos) cand = this.prev[cand];
    let bestLen = 2;
    let bestDist = 0;
    let chain = this.maxChain;
    const maxPossible = Math.min(maxLen, n - pos);
    while (cand >= 0 && chain-- > 0) {
      const dist = pos - cand;
      if (dist > 32768) break;
      if (d[cand + bestLen] === d[pos + bestLen]) {
        let len = 0;
        while (len < maxPossible && d[cand + len] === d[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= this.niceLen || len >= maxPossible) break;
        }
      }
      cand = this.prev[cand];
    }
    return [bestLen, bestDist];
  }
}

// Tokenisasi lazy berbasis panjang (ala zlib): tunda match bila match di posisi
// berikutnya lebih panjang. Dua ronde: ronde 1 dengan biaya fixed, ronde 2 dengan
// biaya Huffman global dari frekuensi ronde 1.
function tokenizeLen(data: Buffer, maxChain: number, niceLen: number): Int32Array {
  const m = new Matcher(data, maxChain, niceLen);
  const toks: number[] = [];
  let pos = 0;
  const n = data.length;
  m.insert(0);
  while (pos < n) {
    const found1 = m.find(pos, 258);
    const len1 = found1[0];
    const dist1 = found1[1];
    let takeMatch = false;
    if (len1 >= 3) {
      let betterNext = false;
      if (pos + 1 < n && len1 < niceLen) {
        m.insert(pos + 1);
        const found2 = m.find(pos + 1, 258);
        if (found2[0] > len1) betterNext = true;
      }
      if (!betterNext) takeMatch = true;
    }
    if (takeMatch) {
      toks.push(257 + (len1 - 3) * 32768 + (dist1 - 1));
      for (let k = 1; k < len1; k++) m.insert(pos + k);
      pos += len1;
      if (pos < n) m.insert(pos);
    } else {
      toks.push(data[pos]);
      pos++;
      if (pos < n) m.insert(pos);
    }
  }
  return Int32Array.from(toks);
}

function blockFrequencies(toks: Int32Array, start: number, end: number): { lit: Uint32Array; dist: Uint32Array } {
  const lit = new Uint32Array(286);
  const dist = new Uint32Array(30);
  for (let i = start; i < end; i++) {
    const t = toks[i];
    if (t < 256) lit[t]++;
    else if (t === 256) lit[256]++;
    else {
      const v = t - 257;
      const len = 3 + Math.floor(v / 32768);
      const distv = 1 + (v % 32768);
      lit[257 + LEN_CODE[len]]++;
      dist[DIST_CODE[distv]]++;
    }
  }
  return { lit, dist };
}

function fixedCode(sym: number): number {
  if (sym < 144) return 0x30 + sym;
  if (sym < 256) return 0x190 + (sym - 144);
  if (sym < 280) return sym - 256;
  return 0xc0 + (sym - 280);
}

function emitDynamicBlock(bw: BitWriter, toks: Int32Array, start: number, end: number, litLen: Uint8Array, distLen: Uint8Array, isFinal: boolean): void {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const rleSyms: number[] = [];
  const rleExtra: number[] = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rleSyms.push(18);
        rleExtra.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        rleSyms.push(17);
        rleExtra.push(r - 3);
        r = 0;
      }
      while (r-- > 0) {
        rleSyms.push(0);
        rleExtra.push(0);
      }
    } else {
      rleSyms.push(v);
      rleExtra.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rleSyms.push(16);
        rleExtra.push(take - 3);
        r -= take;
      }
      while (r-- > 0) {
        rleSyms.push(v);
        rleExtra.push(0);
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of rleSyms) clFreq[s]++;
  let clUsed = 0;
  for (let k = 0; k < 19; k++) if (clFreq[k]) clUsed++;
  if (clUsed < 2) {
    for (let k = 0; k < 19 && clUsed < 2; k++) {
      if (!clFreq[k]) {
        clFreq[k] = 1;
        clUsed++;
      }
    }
  }
  const clLen = lengthLimitedLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  const CL_ORDER: number[] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  const CL_EXTRA: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];
  for (let k = 0; k < rleSyms.length; k++) {
    const s = rleSyms[k];
    bw.writeBitsRev(clCode[s], clLen[s]);
    if (CL_EXTRA[s]) bw.writeBits(rleExtra[k], CL_EXTRA[s]);
  }
  for (let t = start; t < end; t++) {
    const tok = toks[t];
    if (tok < 256) bw.writeBitsRev(litCode[tok], litLen[tok]);
    else if (tok === 256) bw.writeBitsRev(litCode[256], litLen[256]);
    else {
      const v = tok - 257;
      const len = 3 + Math.floor(v / 32768);
      const distv = 1 + (v % 32768);
      const lc = 257 + LEN_CODE[len];
      bw.writeBitsRev(litCode[lc], litLen[lc]);
      if (LEN_EXT[len]) bw.writeBits(len - LEN_BASE[LEN_CODE[len]], LEN_EXT[len]);
      const dc = DIST_CODE[distv];
      bw.writeBitsRev(distCode[dc], distLen[dc]);
      if (DIST_EXT[distv]) bw.writeBits(distv - DIST_BASE[dc], DIST_EXT[distv]);
    }
  }
}

function emitFixedBlock(bw: BitWriter, toks: Int32Array, start: number, end: number, isFinal: boolean): void {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(1, 2);
  for (let t = start; t < end; t++) {
    const tok = toks[t];
    if (tok < 256) bw.writeBitsRev(fixedCode(tok), FIXED_LITLEN[tok]);
    else if (tok === 256) bw.writeBitsRev(fixedCode(256), FIXED_LITLEN[256]);
    else {
      const v = tok - 257;
      const len = 3 + Math.floor(v / 32768);
      const distv = 1 + (v % 32768);
      const lc = 257 + LEN_CODE[len];
      bw.writeBitsRev(fixedCode(lc), FIXED_LITLEN[lc]);
      if (LEN_EXT[len]) bw.writeBits(len - LEN_BASE[LEN_CODE[len]], LEN_EXT[len]);
      bw.writeBitsRev(DIST_CODE[distv], 5);
      if (DIST_EXT[distv]) bw.writeBits(distv - DIST_BASE[DIST_CODE[distv]], DIST_EXT[distv]);
    }
  }
}

// Deflate optimal-parse: 2 ronde tokenisasi (biaya fixed, lalu biaya Huffman global),
// blok per 32768 token dengan Huffman optimal tiap blok (dynamic vs fixed, pilih kecil).
function deflateOpt(data: Buffer, blockTokens: number, maxChain: number, niceLen: number): Buffer {
  const toks = tokenizeLen(data, maxChain, niceLen);
  const toksArr: number[] = [];
  const blocks: number[][] = [];
  let s = 0;
  while (s < toks.length) {
    const e = Math.min(s + blockTokens, toks.length);
    blocks.push([toksArr.length, toksArr.length + (e - s) + 1]);
    for (let i = s; i < e; i++) toksArr.push(toks[i]);
    toksArr.push(256);
    s = e;
  }
  const toksFinal = Int32Array.from(toksArr);
  const bw = new BitWriter(data.length + 65536);
  for (let bi = 0; bi < blocks.length; bi++) {
    const bs = blocks[bi][0];
    const be = blocks[bi][1];
    const isFinal = bi === blocks.length - 1;
    const freqs = blockFrequencies(toksFinal, bs, be);
    const lit = freqs.lit;
    const dist = freqs.dist;
    let litUsed = 0;
    for (let k = 0; k < 286; k++) if (lit[k]) litUsed++;
    if (litUsed < 2) {
      lit[0] = lit[0] || 1;
      lit[1] = lit[1] || 1;
    }
    let distUsed = 0;
    for (let k = 0; k < 30; k++) if (dist[k]) distUsed++;
    if (distUsed < 2) {
      for (let k = 0; k < 30 && distUsed < 2; k++) {
        if (!dist[k]) {
          dist[k] = 1;
          distUsed++;
        }
      }
    }
    const litLen = lengthLimitedLengths(lit, 15);
    const distLen = lengthLimitedLengths(dist, 15);
    const bitCost = (ll: Uint8Array, dd: Uint8Array): number => {
      let bits = 0;
      for (let t = bs; t < be; t++) {
        const tok = toksFinal[t];
        if (tok < 256) bits += ll[tok];
        else if (tok === 256) bits += ll[256];
        else {
          const v = tok - 257;
          const len = 3 + Math.floor(v / 32768);
          const dv = 1 + (v % 32768);
          bits += ll[257 + LEN_CODE[len]] + LEN_EXT[len] + dd[DIST_CODE[dv]] + DIST_EXT[dv];
        }
      }
      return bits;
    };
    const dynBits = bitCost(litLen, distLen);
    const fixBits = bitCost(FIXED_LITLEN, FIXED_DIST);
    if (dynBits + 400 < fixBits) emitDynamicBlock(bw, toksFinal, bs, be, litLen, distLen, isFinal);
    else emitFixedBlock(bw, toksFinal, bs, be, isFinal);
  }
  bw.align();
  return Buffer.from(bw.bytes());
}

function adler32(data: Buffer): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function zlibWrap(rawDeflate: Buffer, data: Buffer): Buffer {
  const out = Buffer.alloc(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  rawDeflate.copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + rawDeflate.length);
  return out;
}

// ---------------- Encode PNG ----------------
function makeChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function encodePng(width: number, height: number, cv: Converted, zdata: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = cv.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
  ];
  if (cv.palette) parts.push(makeChunk("PLTE", cv.palette));
  if (cv.trns) parts.push(makeChunk("tRNS", cv.trns));
  parts.push(makeChunk("IDAT", zdata));
  parts.push(makeChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------- Satu instance ----------------
function processInstance(id: string): number {
  const inPath = join(INPUT_DIR, id, "image.png");
  if (!existsSync(inPath)) return -1;
  const decoded = decodePng(readFileSync(inPath));
  const an = analyze(decoded.rgba);
  const cv = convert(decoded.rgba, decoded.width, decoded.height, an);

  // 7 kandidat filter: 5 fixed + MSAD adaptif + entropi adaptif.
  // Semua di-deflate level 9 dan dipilih yang terkecil (peringkat level 1 terbukti
  // menyesatkan: filter terbaik level 9 sering bukan yang terbaik level 1).
  const modes: (number | string)[] = [0, 1, 2, 3, 4, "msad", "ent"];
  let best: Buffer | null = null;
  let bestFiltered: Buffer | null = null;
  for (const m of modes) {
    const f = filterImage(cv.data, decoded.width, decoded.height, cv.bppOut, m);
    // Dua pengaturan memLevel: memLevel 9 lebih baik di sebagian gambar (mis. i001),
    // memLevel 8 lebih baik di sebagian lain (mis. i003 alpha) — ambil yang terkecil.
    const z9 = deflateSync(f.out, { level: 9, memLevel: 9 });
    const z8 = deflateSync(f.out, { level: 9, memLevel: 8 });
    const z = z8.length < z9.length ? z8 : z9;
    if (!best || z.length < best.length) {
      best = z;
      bestFiltered = f.out;
    }
  }
  // Deflate optimal-parse sendiri pada kandidat terbaik; ambil yang terkecil.
  // Verifikasi round-trip dulu: encoder tulisan-sendiri hanya dipakai bila hasil
  // inflate-nya identik byte-per-byte dengan data terfilter; bila tidak, tetap
  // pakai hasil zlib (aman) — satu stream rusak tidak boleh menghanguskan instance.
  if (bestFiltered) {
    const opt = zlibWrap(deflateOpt(bestFiltered, 32768, 4096, 258), bestFiltered);
    let optOk = false;
    if (opt.length < (best as Buffer).length) {
      try {
        const back = inflateSync(opt);
        optOk = back.length === bestFiltered.length && back.equals(bestFiltered);
      } catch {
        optOk = false;
      }
    }
    if (optOk) best = opt;
  }

  const png = encodePng(decoded.width, decoded.height, cv, best as Buffer);
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "image.png"), png);
  return png.length;
}

// ---------------- Main ----------------
// Satu instance rusak (file corrupt, decode gagal) tidak boleh membunuh
// instance sesudahnya: lewati, lanjutkan ke instance berikutnya, exit 0.
function main(): void {
  for (const id of IDS) {
    try {
      processInstance(id);
    } catch (e) {
      console.error(`[png-squeeze] lewati ${id}: ${(e as Error).message}`);
    }
  }
}

main();
