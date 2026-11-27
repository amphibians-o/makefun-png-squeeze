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

// The exact length of the match between data[a..] and data[b..], capped at
// maxLen: the same value a byte-at-a-time compare returns (the first
// mismatch position), found faster by rejecting on the first two bytes
// when they already differ and otherwise stepping four bytes at a time
// through composed words, finishing bytewise inside the first word that
// differs (or the tail shorter than four bytes). Callers guarantee
// maxLen >= 3, so the first two bytes are always in range.
function matchLen(d, a, b, maxLen) {
  if (d[a] !== d[b]) return 0;
  if (d[a + 1] !== d[b + 1]) return 1;
  let len = 0;
  while (len + 4 <= maxLen) {
    const wa = d[a + len] | (d[a + len + 1] << 8) | (d[a + len + 2] << 16) | (d[a + len + 3] << 24);
    const wb = d[b + len] | (d[b + len + 1] << 8) | (d[b + len + 2] << 16) | (d[b + len + 3] << 24);
    if (wa !== wb) break;
    len += 4;
  }
  while (len < maxLen && d[a + len] === d[b + len]) len++;
  return len;
}

// The chain walk itself is written inline in findMatches below (the two
// tiers as two phases of one loop over local state), where the profile
// showed a separate walk function and its per-call state object costing
// real time. Its proof obligations are stated there.

// For every position, its match frontier: `subs` holds all pairs flat, and
// position i's pairs are subs[subStart[i] .. subStart[i]+2*subCount[i]].
// mlen/mdist hold the longest match. Two tiers, as the original ran them
// in two passes over rebuilt chains: a cheap walk (chain 256, break at
// 32) everywhere, then a deep walk (chain 2048, break at max length,
// adaptive cap) only where the cheap match is short — that is where
// far-away long matches are hiding, and where the deep walk is worth its
// time.
//
// The deep tier here CONTINUES the cheap walk from its end state instead
// of re-walking the rebuilt chain from the head. That is the same
// frontier, not an approximation: both tiers visit one chain in one
// order with one running best, the cheap tier's pairs are exactly the
// deep walk's first pairs (its earlier stop — the break at 32, its
// smaller cap, chain exhaustion — is the only difference), and the
// continuation starts from the next unvisited candidate with the deep
// walk's own limit (the adaptive cap when a match of 32 or more is
// already in hand, as the deep walk's limit would already have been cut
// by it). The original's deep pass then replaced the cheap frontier
// whenever its best was at least the cheap best, which a continued walk
// always satisfies, so writing the continued frontier into the same flat
// array gives the identical pairs. (subs2/subStart2 remain in the result
// for the consumers that select on a negative subStart; no position is
// negative any more.)
function findMatches(data, cheapChain = CHEAP_CHAIN, deepChain = DEEP_CHAIN) {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Int32Array(n);
  const subStart = new Int32Array(n);
  const subCount = new Uint16Array(n);
  // The chains laid out by counting sort: each position's hash is
  // computed once, and `flat` holds every position grouped by hash, in
  // increasing order inside its group at [off[h], off[h+1]). When
  // position i is processed, the first inserted[h] entries of its group
  // are exactly the earlier positions of its hash, so walking the group
  // downwards from there visits the same candidates in the same
  // nearest-first order as the original's head/prev linked chains did —
  // with sequential typed-array reads instead of pointer chasing.
  const npos = Math.max(0, n - MIN_MATCH + 1);
  const hashes = new Uint16Array(npos);
  const off = new Int32Array(HASH_SIZE + 1);
  for (let i = 0; i < npos; i++) {
    const h = hash3(data, i);
    hashes[i] = h;
    off[h + 1]++;
  }
  for (let h = 0; h < HASH_SIZE; h++) off[h + 1] += off[h];
  const flat = new Int32Array(npos);
  {
    const fill = Int32Array.from(off.subarray(0, HASH_SIZE));
    for (let i = 0; i < npos; i++) flat[fill[hashes[i]]++] = i;
  }
  const inserted = new Int32Array(HASH_SIZE);
  // The signature words of every position, by flat index: words[w][m]
  // holds the four bytes at flat[m] + 4w composed into one word (a byte
  // past the data's end composing as 0, the same rule position i's own
  // words are composed by in the walk loop). A walk whose best is at
  // least 4w+3 can reject a candidate on word w alone — a difference
  // anywhere in it caps the match at 4w+3 <= best — reading the words
  // sequentially by flat index instead of reaching into the data at each
  // candidate.
  const words = [new Int32Array(npos), new Int32Array(npos), new Int32Array(npos), new Int32Array(npos)];
  {
    const [w0, w1, w2, w3] = words;
    for (let m = 0; m < npos; m++) {
      const p = flat[m];
      w0[m] = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);
      w1[m] = data[p + 4] | (data[p + 5] << 8) | (data[p + 6] << 16) | (data[p + 7] << 24);
      w2[m] = data[p + 8] | (data[p + 9] << 8) | (data[p + 10] << 16) | (data[p + 11] << 24);
      w3[m] = data[p + 12] | (data[p + 13] << 8) | (data[p + 14] << 16) | (data[p + 15] << 24);
    }
  }
  // The frontiers are written straight into a growable Int32Array (a
  // frontier holds at most 256 pairs: its lens strictly increase inside
  // 3..258), where the original accumulated them in plain arrays and
  // converted at the end; the layout and contents are the same.
  let subs = new Int32Array(Math.max(1024, n * 2));
  let nsubs = 0;
  const [w0, w1, w2, w3] = words;
  for (let i = 0; i < npos; i++) {
    const h = hashes[i];
    const base = off[h];
    if (nsubs + 512 > subs.length) {
      const next = new Int32Array(subs.length * 2);
      next.set(subs.subarray(0, nsubs));
      subs = next;
    }
    // The two walk tiers as two phases over shared local state. Phase 1
    // is the cheap walk (cap cheapChain, stop at a 32 match); phase 2,
    // run only when the cheap best is short and no maximum-length match
    // ended phase 1, CONTINUES the same walk from its end state under
    // the deep caps — the same frontier one deep walk over the chain
    // would produce, as the header comment proves. The hash alone does
    // not guarantee even the first bytes (15-bit hashes collide), so a
    // candidate is only accepted after the exact compare; before it,
    // two rejections, each of which provably caps the candidate's match
    // at the running best: the signature words (word w differing
    // anywhere caps it at 4w+3, so word w may reject while
    // best >= 4w+3) and the byte at offset best. Every visited
    // candidate counts against the running cap, rejections included,
    // exactly as the original's walk counted them.
    const maxLen = Math.min(MAX_MATCH, n - i);
    const limit = i - WINDOW;
    const i0 = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    const i1 = data[i + 4] | (data[i + 5] << 8) | (data[i + 6] << 16) | (data[i + 7] << 24);
    const i2 = data[i + 8] | (data[i + 9] << 8) | (data[i + 10] << 16) | (data[i + 11] << 24);
    const i3 = data[i + 12] | (data[i + 13] << 8) | (data[i + 14] << 16) | (data[i + 15] << 24);
    let best = 0;
    let k = base + inserted[h] - 1;
    let chain = 0;
    let chainLimit = cheapChain;
    let breakAt = 32;
    let adaptLimit = 0;
    let done = false;
    let pairs = 0;
    let ib = data[i];
    for (let phase = 0; phase < 2; phase++) {
      while (k >= base && chain < chainLimit) {
        const cand = flat[k];
        if (cand < limit) { k = base - 1; break; }
        if (best >= MIN_MATCH &&
            (w0[k] !== i0 ||
             (best >= 7 && w1[k] !== i1) ||
             (best >= 11 && w2[k] !== i2) ||
             (best >= 15 && w3[k] !== i3) ||
             data[cand + best] !== ib)) {
          k--;
          chain++;
          continue;
        }
        const len = matchLen(data, cand, i, maxLen);
        if (len > best) {
          best = len;
          if (len >= MIN_MATCH) {
            ib = data[i + best];
            subs[nsubs++] = len;
            subs[nsubs++] = i - cand;
            pairs++;
          }
          if (len >= breakAt || len >= maxLen) {
            if (len >= maxLen) done = true;
            k--;
            chain++;
            break;
          }
          if (adaptLimit && len >= 32) chainLimit = adaptLimit;
        }
        k--;
        chain++;
      }
      if (phase === 0) {
        if (best >= DEEP_BELOW || done) break;
        breakAt = MAX_MATCH;
        adaptLimit = ADAPT_LIMIT;
        chainLimit = best >= 32 ? ADAPT_LIMIT : deepChain;
      }
    }
    if (pairs > 0) {
      subStart[i] = nsubs - pairs * 2;
      subCount[i] = pairs;
      mlen[i] = subs[nsubs - 2];
      mdist[i] = subs[nsubs - 1];
    }
    inserted[h]++;
  }
  return {
    mlen, mdist,
    subs: subs.subarray(0, nsubs), subs2: new Int32Array(0),
    subStart, subStart2: new Int32Array(n), subCount,
  };
}

// ---- Optimal parse (dynamic programming) ----------------------------------
// The DP's work buffers, reused across calls (a parse is not reentrant and
// nothing in its result references them: the returned ops are fresh arrays
// and totalCost a number). Every cell a call reads is one it wrote earlier
// in the same call, so reuse cannot change a result. Costs are integers
// (code lengths and extra-bit counts), far inside Int32 range for a
// block, so the DP runs on Int32Arrays where the original used Float64:
// every sum and comparison is the same integer either way.
let _cost = new Int32Array(0);
let _choiceLen = new Int32Array(0);
let _choiceDist = new Int32Array(0);
const COST_INF = 1 << 29;

function optimalParse(data, start, end, M, litLen, distLen) {
  const n = end - start;
  if (_cost.length < n + 1) {
    _cost = new Int32Array(n + 1);
    _choiceLen = new Int32Array(n);
    _choiceDist = new Int32Array(n);
  }
  const cost = _cost;
  const choiceLen = _choiceLen;
  const choiceDist = _choiceDist;
  const INF = COST_INF;
  for (let i = 0; i <= n; i++) cost[i] = INF;
  cost[n] = 0;
  const litCost = new Int32Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = litLen[s] === 0 ? INF : litLen[s];
  const distCost = new Int32Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] === 0 ? INF : distLen[s];
  const lenCost = new Int32Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litCost[257 + s] === INF ? INF : litCost[257 + s] + LEN_EXTRA[s];
  // Distance cost (symbol + extra bits) per distance symbol, precomputed.
  const dcOf = new Int32Array(30);
  for (let s = 0; s < 30; s++) dcOf[s] = distCost[s] === INF ? INF : distCost[s] + DIST_EXTRA[s];
  const subCount = M.subCount;
  const subStart = M.subStart;
  const subStart2 = M.subStart2;
  const subs = M.subs;
  const subs2 = M.subs2;
  // Per length symbol: the longest length it can stand for (its range's
  // top, 258 for the last), precomputed so the pair loop is one compare.
  const capTop = new Int32Array(29);
  for (let s = 0; s < 29; s++) capTop[s] = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let i = n - 1; i >= 0; i--) {
    const pos = start + i;
    let best = cost[i + 1] + litCost[data[pos]];
    let bl = 0;
    let bd = 0;
    const cnt = subCount[pos];
    if (cnt > 0) {
      // Frontier pairs (len, dist): lengths up to pair j's len may use pair
      // j's dist; lengths a nearer pair already covers are dominated, so
      // pair j's symbol loop starts at the symbol holding prevLen.
      const st = subStart[pos];
      const a = st >= 0 ? subs : subs2;
      let o = st >= 0 ? st : subStart2[pos];
      const oEnd = o + cnt * 2;
      let prevLen = 0;
      for (; o < oEnd; o += 2) {
        const L = a[o];
        const d = a[o + 1];
        const dc = dcOf[DIST_SYM[d]];
        if (dc < INF) {
          const s0 = LEN_SYM[Math.max(prevLen + 1, MIN_MATCH)];
          const sEnd = LEN_SYM[L] + 1;
          for (let s = s0; s < sEnd; s++) {
            if (lenCost[s] === INF) continue;
            const top = L < capTop[s] ? L : capTop[s];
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
      const s = LEN_SYM[bl];
      litFreq[257 + s]++;
      const d = choiceDist[i];
      const ds = DIST_SYM[d];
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
  // The byte and distance-symbol sets a block holds do not depend on the
  // parse iteration, so they are gathered once here; the original
  // re-gathered them inside ensurePresent/ensureDistPresent on every
  // iteration and floored the same frequencies with them.
  const byteSeen = bytesSeen(data, start, end);
  const distSeen = distSymbolsSeen(M, start, end);
  let litL = initLit;
  let distL = initDist;
  let best = null;
  let stale = 0;
  for (let iter = 0; iter < 4; iter++) {
    const p = optimalParse(data, start, end, M, litL, distL);
    const ll = codeLengths(floorSeen(p.litFreq, byteSeen), 15);
    const dl = codeLengths(floorSeen(p.distFreq, distSeen), 15);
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

// The set of byte values occurring in data[start, end).
function bytesSeen(data, start, end) {
  const seen = new Uint8Array(256);
  for (let i = start; i < end; i++) seen[data[i]] = 1;
  return seen;
}

// The set of distance symbols the matcher can produce in [start, end).
function distSymbolsSeen(M, start, end) {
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
  return seen;
}

// A copy of `freq` with every seen symbol's frequency floored to 1 when it
// was 0: a symbol the block can emit must have a nonzero frequency, or a
// later parse could not use it. (ensurePresent for literal frequencies,
// ensureDistPresent for distance frequencies in the original.)
function floorSeen(freq, seen) {
  const out = Int32Array.from(freq);
  for (let s = 0; s < seen.length; s++) if (seen[s] && out[s] === 0) out[s] = 1;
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
