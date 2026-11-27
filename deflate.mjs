// Optimal-parsing DEFLATE encoder (zopfli-style, written for this entry).
// Pure Node built-ins + own code; deterministic: no clock, no randomness.
// Takes filtered PNG scanline bytes, returns one zlib stream (Uint8Array).
import { adler32 } from './png.mjs';

// ---- DEFLATE tables -------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  let s = 0;
  for (let i = 0; i < 29; i++) { if (LEN_BASE[i] <= len) s = i; else break; }
  return s;
}
function distSymbol(dist) {
  let s = 0;
  for (let i = 0; i < 30; i++) { if (DIST_BASE[i] <= dist) s = i; else break; }
  return s;
}
// Lookup tables: length (3..258) -> length symbol; distance -> dist symbol.
const LEN_SYM = new Uint8Array(259);
for (let l = 0; l <= 258; l++) LEN_SYM[l] = lenSymbol(Math.max(3, l));
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM[d] = distSymbol(d);

// ---- Bit writer (LSB-first stream) ----------------------------------------
class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  write(bits, value) {
    this.bitbuf |= (value & ((bits === 32 ? 0xffffffff : (1 << bits) - 1))) << this.bitcnt;
    this.bitcnt += bits;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  // Write a Huffman code (given MSB-first as (code, len)) into the LSB-first stream.
  // The code's bits must go out most-significant first, so reverse them here.
  writeCode(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >>> i) & 1);
    this.write(len, v);
  }
  finish() {
    if (this.bitcnt > 0) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf = 0; this.bitcnt = 0; }
    return Uint8Array.from(this.bytes);
  }
}

// ---- Length-limited Huffman (package-merge) -------------------------------
// Optimal length-limited code lengths (Larmore & Hirschberg's package-merge,
// as described at guru.multimedia.cx and implemented in FFmpeg's
// mjpegenc_huffman.c): lists 0..maxBits, where list(i+1) holds the packages
// formed by pairing adjacent items of sorted list(i) plus the n singletons
// (except the last list, packages only); select the n-1 least-score items of
// the last list; a symbol's length is its total multiplicity across them.
// Returns Uint8Array of code lengths (0 = unused); the code is complete
// (Kraft sum 1) whenever at least two symbols are used and n <= 2^maxBits.
function codeLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    for (let i = 0; i < n; i++) if (i !== used[0]) { lengths[i] = 1; break; }
    return lengths;
  }
  const L = maxBits;
  // Package nodes: {w, a, b}; a/b are refs {s: symbol} or {p: package index}.
  const pkgs = [];
  const sref = (s) => ({ s });
  const pref = (i) => ({ p: i });
  const singles = () => used.slice().sort((a, b) => (freqs[a] - freqs[b]) || (a - b))
    .map((s) => ({ w: freqs[s], r: sref(s) }));
  let list = singles();
  for (let lvl = 1; lvl <= L; lvl++) {
    const npkg = [];
    for (let j = 0; j + 1 < list.length; j += 2) {
      const a = list[j];
      const b = list[j + 1];
      const id = pkgs.length;
      pkgs.push({ w: a.w + b.w, a: a.r, b: b.r });
      npkg.push({ w: a.w + b.w, r: pref(id) });
    }
    if (lvl === L) { list = npkg; break; }
    const sgl = singles();
    const merged = [];
    let p = 0;
    let q = 0;
    while (p < npkg.length || q < sgl.length) {
      if (q >= sgl.length || (p < npkg.length && npkg[p].w <= sgl[q].w)) merged.push(npkg[p++]);
      else merged.push(sgl[q++]);
    }
    list = merged;
  }
  const need = used.length - 1;
  const selected = list.slice(0, Math.min(need, list.length));
  const count = (r) => {
    if (r.s !== undefined) { lengths[r.s]++; return; }
    const pk = pkgs[r.p];
    count(pk.a);
    count(pk.b);
  };
  for (const it of selected) count(it.r);
  return lengths;
}

// Canonical Huffman codes from lengths.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  let code = 0;
  const nextCode = new Uint16Array(16);
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

// ---- LZ77 match finding (hash chains) -------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const CHEAP_CHAIN = 256;    // cheap pass: walk at most this many candidates
const DEEP_CHAIN = 1024;    // deep pass: walk at most this many candidates
const DEEP_BELOW = 33;      // deep pass where the cheap match is at most 32
                            // (32 is the cheap pass's cap, so capped positions
                            // get a deep search too)
const ADAPT_LIMIT = 1024;   // once a >=32 match is found, cap the deep walk here
const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

function hash3(d, i) {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & (HASH_SIZE - 1));
}

// Walk one hash chain for position i, appending the match frontier to
// `out`: pairs (len, dist) with len strictly increasing and dist strictly
// increasing, where each pair is the longest match seen up to that distance
// (candidates are visited nearest first). For any target length, the
// cheapest distance achieving it is the first pair whose len covers it.
// `limit` is the window floor, `maxChain` the walk cap, `breakAt` the "good
// enough" length that ends the walk early. The hash alone does not
// guarantee even the first bytes (15-bit hashes collide), so a candidate is
// only accepted after a full compare from 0; the byte at offset `best` is a
// cheap pre-filter. Returns the number of pairs appended.
function searchChain(data, head, prev, i, maxChain, breakAt, adaptLimit, out) {
  const n = data.length;
  const maxLen = Math.min(MAX_MATCH, n - i);
  const limit = i - WINDOW;
  let best = 0;
  let pairs = 0;
  let cand = head[hash3(data, i)];
  let chain = 0;
  let chainLimit = maxChain;
  while (cand >= limit && cand >= 0 && chain < chainLimit) {
    if (best < maxLen && (best < MIN_MATCH || data[cand + best] === data[i + best])) {
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len > best) {
        best = len;
        if (len >= MIN_MATCH) { out.push(len, i - cand); pairs++; }
        if (len >= breakAt || len >= maxLen) break;
        if (adaptLimit && len >= 32) chainLimit = adaptLimit;
      }
    }
    cand = prev[cand];
    chain++;
  }
  return pairs;
}

// For every position, its match frontier: `subs` holds all pairs flat, and
// position i's pairs are subs[subStart[i] .. subStart[i]+2*subCount[i]].
// mlen/mdist hold the longest match. Two tiers: a cheap pass (chain 256,
// break at 32) everywhere, then a deep pass (chain 2048, break at max
// length, adaptive cap) only where the cheap match is short — that is where
// far-away long matches are hiding, and where the deep walk is worth its
// time. The deep walk re-visits the near candidates, so its frontier
// replaces the cheap one where it runs.
function findMatches(data, cheapChain = CHEAP_CHAIN, deepChain = DEEP_CHAIN) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const mlen = new Uint16Array(n);
  const mdist = new Int32Array(n);
  const subStart = new Int32Array(n);
  const subCount = new Uint16Array(n);
  let subs = [];
  const scratch = [];
  for (let i = 0; i + MIN_MATCH <= n; i++) {
    const h = hash3(data, i);
    scratch.length = 0;
    const pairs = searchChain(data, head, prev, i, cheapChain, 32, 0, scratch);
    if (pairs > 0) {
      subStart[i] = subs.length;
      subCount[i] = pairs;
      for (let k = 0; k < scratch.length; k++) subs.push(scratch[k]);
      mlen[i] = scratch[scratch.length - 2];
      mdist[i] = scratch[scratch.length - 1];
    }
    prev[i] = head[h];
    head[h] = i;
  }
  // Deep pass: rebuild the chains incrementally (so only earlier positions
  // are candidates) and search again where the cheap match is short. The
  // rebuilt frontiers go into a second flat array; positions the deep pass
  // improves switch to it (flagged by a negative subStart).
  head.fill(-1);
  prev.fill(-1);
  let subs2 = [];
  const subStart2 = new Int32Array(n);
  for (let i = 0; i + MIN_MATCH <= n; i++) {
    const h = hash3(data, i);
    if (mlen[i] < DEEP_BELOW) {
      scratch.length = 0;
      const pairs = searchChain(data, head, prev, i, deepChain, MAX_MATCH, ADAPT_LIMIT, scratch);
      if (pairs > 0 && scratch[scratch.length - 2] >= mlen[i]) {
        subStart2[i] = subs2.length;
        subCount[i] = pairs;
        subStart[i] = -1; // marker: read from subs2 via subStart2
        for (let k = 0; k < scratch.length; k++) subs2.push(scratch[k]);
        mlen[i] = scratch[scratch.length - 2];
        mdist[i] = scratch[scratch.length - 1];
      }
    }
    prev[i] = head[h];
    head[h] = i;
  }
  subs = Int32Array.from(subs);
  subs2 = Int32Array.from(subs2);
  return { mlen, mdist, subs, subs2, subStart, subStart2, subCount };
}

// ---- Optimal parse (dynamic programming) ----------------------------------
function optimalParse(data, start, end, M, litLen, distLen) {
  const n = end - start;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n);
  const choiceDist = new Int32Array(n);
  const INF = Infinity;
  for (let i = 0; i <= n; i++) cost[i] = INF;
  cost[n] = 0;
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = litLen[s] === 0 ? INF : litLen[s];
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] === 0 ? INF : distLen[s];
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litCost[257 + s] === INF ? INF : litCost[257 + s] + LEN_EXTRA[s];
  // Distance cost (symbol + extra bits) per distance symbol, precomputed.
  const dcOf = new Float64Array(30);
  for (let s = 0; s < 30; s++) dcOf[s] = distCost[s] === INF ? INF : distCost[s] + DIST_EXTRA[s];
  for (let i = n - 1; i >= 0; i--) {
    const pos = start + i;
    let best = cost[i + 1] + litCost[data[pos]];
    let bl = 0;
    let bd = 0;
    const cnt = M.subCount[pos];
    if (cnt > 0) {
      // Frontier pairs (len, dist): lengths up to pair j's len may use pair
      // j's dist; lengths a nearer pair already covers are dominated, so
      // pair j's symbol loop starts at the symbol holding prevLen.
      const st = M.subStart[pos];
      const a = st >= 0 ? M.subs : M.subs2;
      let o = st >= 0 ? st : M.subStart2[pos];
      const oEnd = o + cnt * 2;
      let prevLen = 0;
      for (; o < oEnd; o += 2) {
        const L = a[o];
        const d = a[o + 1];
        const dc = dcOf[DIST_SYM[d]];
        if (dc < INF) {
          const s0 = prevLen >= MIN_MATCH ? LEN_SYM[prevLen] : 0;
          for (let s = s0; s < 29; s++) {
            const base = LEN_BASE[s];
            if (base > L) break;
            if (lenCost[s] === INF) continue;
            const top = s === 28 ? 258 : Math.min(L, LEN_BASE[s + 1] - 1);
            if (top <= prevLen) continue;
            const c = cost[i + top] + lenCost[s] + dc;
            if (c < best) { best = c; bl = top; bd = d; }
          }
        }
        prevLen = L;
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  const opsSym = [];
  const opsExtra = [];
  const opsExtraBits = [];
  const opsDist = [];
  const opsDistExtra = [];
  let i = 0;
  while (i < n) {
    const pos = start + i;
    const bl = choiceLen[i];
    if (bl === 0) {
      const b = data[pos];
      litFreq[b]++;
      opsSym.push(b); opsExtra.push(0); opsExtraBits.push(0); opsDist.push(0); opsDistExtra.push(0);
      i++;
    } else {
      const s = lenSymbol(bl);
      litFreq[257 + s]++;
      const d = choiceDist[i];
      const ds = distSymbol(d);
      distFreq[ds]++;
      opsSym.push(257 + s);
      opsExtra.push(bl - LEN_BASE[s]); opsExtraBits.push(LEN_EXTRA[s]);
      opsDist.push(ds); opsDistExtra.push(d - DIST_BASE[ds]);
      i += bl;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq, opsSym, opsExtra, opsExtraBits, opsDist, opsDistExtra, totalCost: cost[0] };
}

// ---- Dynamic block writer --------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function writeDynamicBlock(bw, last, litLengths, distLengths, parse) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  const items = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push({ sym: 18, extra: take - 11, extraBits: 7 }); r -= take; }
      if (r >= 3) { items.push({ sym: 17, extra: r - 3, extraBits: 3 }); r = 0; }
      while (r > 0) { items.push({ sym: 0, extra: 0, extraBits: 0 }); r--; }
    } else {
      items.push({ sym: v, extra: 0, extraBits: 0 });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push({ sym: 16, extra: take - 3, extraBits: 2 }); r -= take; }
      while (r > 0) { items.push({ sym: v, extra: 0, extraBits: 0 }); r--; }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const it of items) clFreq[it.sym]++;
  const clLengths = codeLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(1, last ? 1 : 0);
  bw.write(2, 2); // dynamic Huffman
  bw.write(5, hlit - 257);
  bw.write(5, hdist - 1);
  bw.write(4, hclen - 4);
  for (let k = 0; k < hclen; k++) bw.write(3, clLengths[CL_ORDER[k]]);
  for (const it of items) {
    bw.writeCode(clCodes[it.sym], clLengths[it.sym]);
    if (it.extraBits > 0) bw.write(it.extraBits, it.extra);
  }
  const { opsSym, opsExtra, opsExtraBits, opsDist, opsDistExtra } = parse;
  for (let k = 0; k < opsSym.length; k++) {
    const s = opsSym[k];
    bw.writeCode(litCodes[s], litLengths[s]);
    if (s >= 257 && s <= 285) {
      if (opsExtraBits[k] > 0) bw.write(opsExtraBits[k], opsExtra[k]);
      const ds = opsDist[k];
      bw.writeCode(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(DIST_EXTRA[ds], opsDistExtra[k]);
    }
  }
  bw.writeCode(litCodes[256], litLengths[256]);
}

// Fixed-Huffman block writer (BTYPE=01): no header tables, so it can win
// on small blocks where a dynamic header costs more than it saves.
const FIXED_LIT = (() => {
  const l = new Uint8Array(286);
  for (let i = 0; i < 286; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(30).fill(5);

function writeFixedBlock(bw, last, parse) {
  const litCodes = canonicalCodes(FIXED_LIT);
  const distCodes = canonicalCodes(FIXED_DIST);
  bw.write(1, last ? 1 : 0);
  bw.write(2, 1); // fixed Huffman
  const { opsSym, opsExtra, opsExtraBits, opsDist, opsDistExtra } = parse;
  for (let k = 0; k < opsSym.length; k++) {
    const s = opsSym[k];
    bw.writeCode(litCodes[s], FIXED_LIT[s]);
    if (s >= 257 && s <= 285) {
      if (opsExtraBits[k] > 0) bw.write(opsExtraBits[k], opsExtra[k]);
      const ds = opsDist[k];
      bw.writeCode(distCodes[ds], FIXED_DIST[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(DIST_EXTRA[ds], opsDistExtra[k]);
    }
  }
  bw.writeCode(litCodes[256], FIXED_LIT[256]);
}

// Encode one block into a BitWriter. Optimal-parse passes are iterated:
// each pass parses under the previous pass's code lengths, derives new
// lengths from its own frequencies, and the candidate block is actually
// written to a scratch writer so the winner is chosen by true byte size,
// not by the parse's estimated cost. Stops after two non-improving passes
// (at most four). Small blocks also try a fixed-Huffman encoding. The
// caller passes the previous block's winning lengths as the starting
// point (warm start: neighbouring blocks have similar statistics, so the
// iteration converges in fewer passes); returns this block's winners.
function encodeBlock(bw, last, data, start, end, M, initLit, initDist) {
  const scratch = (write) => {
    const w = new BitWriter();
    write(w);
    return w.finish().length;
  };
  let litL = initLit;
  let distL = initDist;
  let best = null;
  let stale = 0;
  for (let iter = 0; iter < 4; iter++) {
    const p = optimalParse(data, start, end, M, litL, distL);
    const ll = codeLengths(ensurePresent(p.litFreq, data, start, end), 15);
    const dl = codeLengths(ensureDistPresent(p.distFreq, M, start, end), 15);
    const size = scratch((w) => writeDynamicBlock(w, last, ll, dl, p));
    if (best === null || size < best.size) { best = { size, p, ll, dl, fixed: false }; stale = 0; }
    else if (++stale >= 1 && iter >= 1) break;
    litL = ll;
    distL = dl;
  }
  if (end - start <= 65536) {
    const p = optimalParse(data, start, end, M, FIXED_LIT, FIXED_DIST);
    const size = scratch((w) => writeFixedBlock(w, last, p));
    if (size < best.size) best = { size, p, ll: FIXED_LIT, dl: FIXED_DIST, fixed: true };
  }
  if (best.fixed) writeFixedBlock(bw, last, best.p);
  else writeDynamicBlock(bw, last, best.ll, best.dl, best.p);
  return best;
}

// Every byte value occurring in the block must have a nonzero literal
// frequency, or the second parse could not emit it as a literal.
function ensurePresent(litFreq, data, start, end) {
  const out = Int32Array.from(litFreq);
  const seen = new Uint8Array(256);
  for (let i = start; i < end; i++) seen[data[i]] = 1;
  for (let b = 0; b < 256; b++) if (seen[b] && out[b] === 0) out[b] = 1;
  return out;
}

// Every distance symbol the matcher can produce in the block must have a
// nonzero frequency, or the second parse could not use that match.
function ensureDistPresent(distFreq, M, start, end) {
  const out = Int32Array.from(distFreq);
  const seen = new Uint8Array(30);
  for (let i = start; i < end; i++) {
    const cnt = M.subCount[i];
    if (cnt > 0) {
      const st = M.subStart[i];
      const a = st >= 0 ? M.subs : M.subs2;
      const o = st >= 0 ? st : M.subStart2[i];
      for (let j = o + 1; j < o + cnt * 2; j += 2) seen[DIST_SYM[a[j]]] = 1;
    }
  }
  for (let s = 0; s < 30; s++) if (seen[s] && out[s] === 0) out[s] = 1;
  return out;
}

// ---- Block split optimization (zopfli-style, estimate-driven) -------------
// A single greedy parse over the whole data yields an LZ77 symbol sequence.
// Candidate split points are the symbol boundaries nearest to multiples of
// SPLIT_STEP, plus the boundaries of the fixed BLOCK grid (so the grid
// partition is always inside the search space). Prefix snapshots of the
// symbol frequencies at the candidates give exact interval frequencies; a
// block's estimated cost is its entropy under its own frequencies, plus the
// parse's exact extra bits, plus a fixed per-block header charge. A small
// DP picks the partition minimizing the estimated total. The blocks are
// then encoded with the exact machinery above, so the estimate only steers
// placement; every block is still chosen by true written bytes.
const SPLIT_STEP = 8192;
const SPLIT_MIN = 8192;
const SPLIT_HDR = 800;

function chooseBlocks(data, M) {
  const n = data.length;
  if (n < 2 * SPLIT_MIN) return [0];
  // Greedy parse (longest match at every position).
  const opPos = [];
  const opLit = [];
  const opDist = [];
  const opExtra = [];
  let i = 0;
  while (i < n) {
    const ml = M.mlen[i];
    if (ml >= MIN_MATCH) {
      const s = LEN_SYM[ml];
      const ds = DIST_SYM[M.mdist[i]];
      opPos.push(i); opLit.push(257 + s); opDist.push(ds);
      opExtra.push(LEN_EXTRA[s] + DIST_EXTRA[ds]);
      i += ml;
    } else {
      opPos.push(i); opLit.push(data[i]); opDist.push(-1); opExtra.push(0);
      i += 1;
    }
  }
  const nops = opPos.length;
  // Candidate boundary op indices.
  const candSet = new Set([0, nops]);
  let target = SPLIT_STEP;
  let gtarget = BLOCK;
  for (let k = 1; k < nops; k++) {
    const p = opPos[k];
    if (p >= target) {
      candSet.add(k);
      target = (Math.floor(p / SPLIT_STEP) + 1) * SPLIT_STEP;
    }
    if (p >= gtarget) {
      candSet.add(k);
      gtarget = (Math.floor(p / BLOCK) + 1) * BLOCK;
    }
  }
  const candOp = [...candSet].sort((a, b) => a - b);
  const C = candOp.length;
  const candPos = candOp.map((k) => (k === nops ? n : opPos[k]));
  // Prefix snapshots at the candidates: lit freqs (286) then dist freqs (30).
  const snap = new Int32Array(C * 316);
  const extraPre = new Float64Array(C);
  const distOpsPre = new Int32Array(C);
  const runLit = new Int32Array(286);
  const runDist = new Int32Array(30);
  let extra = 0;
  let distOps = 0;
  let ptr = 0;
  for (let c = 0; c < C; c++) {
    const upto = candOp[c];
    while (ptr < upto) {
      runLit[opLit[ptr]]++;
      if (opDist[ptr] >= 0) { runDist[opDist[ptr]]++; distOps++; }
      extra += opExtra[ptr];
      ptr++;
    }
    snap.set(runLit, c * 316);
    snap.set(runDist, c * 316 + 286);
    extraPre[c] = extra;
    distOpsPre[c] = distOps;
  }
  // log2 lookup table over every frequency value that can occur (the DP
  // evaluates O(C^2) interval costs; a table beats Math.log2 per symbol).
  let maxF = 0;
  const lastRow = (C - 1) * 316;
  for (let s = 0; s < 316; s++) if (snap[lastRow + s] > maxF) maxF = snap[lastRow + s];
  const LOG = new Float64Array(Math.max(maxF, nops) + 2);
  for (let f = 1; f < LOG.length; f++) LOG[f] = Math.log2(f);
  const blockEst = (a, b) => {
    const oa = a * 316;
    const ob = b * 316;
    const litTotal = candOp[b] - candOp[a] + 1; // ops + end-of-block symbol
    const logT = LOG[litTotal];
    let cost = 0;
    for (let s = 0; s < 286; s++) {
      let f = snap[ob + s] - snap[oa + s];
      if (s === 256) f += 1;
      if (f > 0) cost += f * (logT - LOG[f]);
    }
    const dTotal = distOpsPre[b] - distOpsPre[a];
    if (dTotal > 0) {
      const logD = LOG[dTotal];
      for (let s = 0; s < 30; s++) {
        const f = snap[ob + 286 + s] - snap[oa + 286 + s];
        if (f > 0) cost += f * (logD - LOG[f]);
      }
    }
    return cost + (extraPre[b] - extraPre[a]) + SPLIT_HDR;
  };
  // DP over candidates.
  const best = new Float64Array(C).fill(Infinity);
  const prev = new Int32Array(C).fill(-1);
  best[0] = 0;
  for (let b = 1; b < C; b++) {
    for (let a = 0; a < b; a++) {
      if (best[a] === Infinity) continue;
      if (candPos[b] - candPos[a] < SPLIT_MIN && !(a === 0 && b === C - 1)) continue;
      const c = best[a] + blockEst(a, b);
      if (c < best[b]) { best[b] = c; prev[b] = a; }
    }
  }
  const starts = [];
  let cur = C - 1;
  while (cur > 0) {
    const a = prev[cur];
    if (a < 0) break;
    starts.push(candPos[a]);
    cur = a;
  }
  starts.reverse();
  return starts.length > 0 && starts[0] === 0 ? starts : [0];
}

// ---- Top level --------------------------------------------------------------
const BLOCK = 262144;

export function deflateBest(data, chains = null) {
  const n = data.length;
  const bw = new BitWriter();
  if (n === 0) {
    bw.write(1, 1);
    bw.write(2, 1); // fixed Huffman, empty
    bw.writeCode(0, 7); // end of block (256 = 0000000)
    const body = bw.finish();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78; out[1] = 0xda;
    out.set(body, 2);
    new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
    return out;
  }
  const M = chains === null ? findMatches(data) : findMatches(data, chains.cheap, chains.deep);
  const starts = chooseBlocks(data, M);
  let seedLit = new Uint8Array(286).fill(8);
  let seedDist = new Uint8Array(30).fill(5);
  for (let b = 0; b < starts.length; b++) {
    const s = starts[b];
    const e = b + 1 < starts.length ? starts[b + 1] : n;
    const best = encodeBlock(bw, b === starts.length - 1, data, s, e, M, seedLit, seedDist);
    if (!best.fixed) {
      // Floor the winners before seeding the next block: a symbol unused
      // in this block has length 0, which the next block's parse would
      // read as infinite cost and collapse around. A floored length keeps
      // it merely expensive.
      seedLit = Uint8Array.from(best.ll, (l) => (l === 0 ? 12 : l));
      seedDist = Uint8Array.from(best.dl, (l) => (l === 0 ? 10 : l));
    }
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}
