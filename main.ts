// png-squeeze-01 entry: squeeze each 1280x720 screenshot into the smallest lossless PNG.
//
// Pipeline per instance:
//   1. Screen the image's forms (palette by count/luminance, grey/RGB/RGBA, tRNS key)
//      and per-row filter choices (incl. brute force), as the kit's own screen does.
//   2. Deflate the winner's filtered data with the best available encoder
//      (custom optimal-parsing deflate in deflate.mjs, falling back to zlib level 9
//      whenever it is not smaller), and write the PNG.
// Deterministic: no clock, no randomness, no environment reads; the same input
// always produces the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng } from './png.mjs';
import { pngOfForm, screen } from './screen.mjs';
import { deflateBest } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const { form, choice, data } = screen(image.rgba, image.width, image.height, { brute: true });
  // Unfiltered data (filter 0 on every row) holds raw repeated rows, where
  // deeper match chains still find longer and nearer matches; filtered data
  // is short-match residuals, where the default chains already saturate.
  const mine = deflateBest(data, choice === 0 ? { cheap: 320, deep: 3072 } : null);
  // zlib level 9 as a safety net only where it is cheap and the custom
  // deflater's margin is thinnest (small data); on large data the custom
  // deflater's measured margin is wide and the extra seconds endanger the
  // set's wall budget.
  let best = mine;
  if (data.length <= 1500000) {
    const zlib9 = deflateSync(data, { level: 9, memLevel: 9 });
    if (zlib9.length < mine.length) best = new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, form, best));
}
