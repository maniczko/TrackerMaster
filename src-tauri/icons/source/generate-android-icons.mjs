// Generates the Android mipmap launcher icons under src-tauri/icons/android from the
// approved Concept A "Pierścień" geometry using deterministic 4x4 supersampled SDF rendering
// and built-in Node PNG encoding (no browser binary required).
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const androidRoot = join(dirname(here), 'android');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedRect(px, py, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(px - cx) - (halfW - radius);
  const qy = Math.abs(py - cy) - (halfH - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

function blendOver(dst, sr, sg, sb, sa) {
  if (sa <= 0) return dst;
  const inv = 1 - sa;
  const outA = sa + dst[3] * inv;
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (sr * sa + dst[0] * dst[3] * inv) / outA,
    (sg * sa + dst[1] * dst[3] * inv) / outA,
    (sb * sa + dst[2] * dst[3] * inv) / outA,
    outA,
  ];
}

function coverage(dist, aa) {
  if (dist <= -aa) return 1;
  if (dist >= aa) return 0;
  return 0.5 - dist / (2 * aa);
}

/** Distance from (px, py) to the 270° round-capped circular arc centered at (cx, cy) starting top (12 o'clock) clockwise to 9 o'clock. */
function sdArc(px, py, cx, cy, radius, halfStroke) {
  const dx = px - cx;
  const dy = py - cy;
  const topCap = Math.hypot(dx, dy + radius);
  const leftCap = Math.hypot(dx + radius, dy);
  const onMissingQuadrant = dx < 0 && dy < 0;
  const radialDist = Math.abs(Math.hypot(dx, dy) - radius);
  const centerDist = onMissingQuadrant ? Math.min(topCap, leftCap) : Math.min(radialDist, topCap, leftCap);
  return centerDist - halfStroke;
}

function renderVariant(size, mode) {
  const rgba = Buffer.alloc(size * size * 4);
  const sub = 4;
  const invSub2 = 1 / (sub * sub);
  // Master viewBox dimensions matching Concept A "Pierścień" and Android 108dp adaptive grid.
  const scale = mode === 'foreground' ? 108 / size : 48 / size;
  const aa = 0.75 * scale;
  const cx = mode === 'foreground' ? 54 : 24;
  const ringR = mode === 'foreground' ? 23.5 : 12.5;
  const halfStroke = mode === 'foreground' ? 4.75 : 2.5;
  const dotC = mode === 'foreground' ? 37.383 : 15.161;
  const dotR = mode === 'foreground' ? 6.8 : 3.6;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const vx = (x + (sx + 0.5) / sub) * scale;
          const vy = (y + (sy + 0.5) / sub) * scale;
          let pixel = [0, 0, 0, 0];

          if (mode === 'launcher' || mode === 'round') {
            const plateDist = mode === 'launcher'
              ? sdRoundedRect(vx, vy, 24, 24, 22, 22, 11)
              : Math.hypot(vx - 24, vy - 24) - 22;
            const plateCov = coverage(plateDist, aa);
            if (plateCov > 0) {
              const t = Math.min(1, Math.max(0, (vy - 2) / 44));
              const pr = (0x1f + (0x10 - 0x1f) * t) / 255;
              const pg = (0x4d + (0x2b - 0x4d) * t) / 255;
              const pb = (0x54 + (0x34 - 0x54) * t) / 255;
              pixel = blendOver(pixel, pr, pg, pb, plateCov);
            }
          }

          const arcDist = sdArc(vx, vy, cx, cx, ringR, halfStroke);
          const arcCov = coverage(arcDist, aa);
          if (arcCov > 0) {
            pixel = blendOver(pixel, 1, 1, 1, arcCov);
          }

          const dotDist = Math.hypot(vx - dotC, vy - dotC) - dotR;
          const dotCov = coverage(dotDist, aa);
          if (dotCov > 0) {
            pixel = blendOver(pixel, 0x1b / 255, 0xb5 / 255, 0xb2 / 255, dotCov);
          }

          accR += pixel[0] * pixel[3];
          accG += pixel[1] * pixel[3];
          accB += pixel[2] * pixel[3];
          accA += pixel[3];
        }
      }
      const off = (y * size + x) * 4;
      const outA = accA * invSub2;
      if (outA <= 0) {
        rgba[off] = 0;
        rgba[off + 1] = 0;
        rgba[off + 2] = 0;
        rgba[off + 3] = 0;
      } else {
        rgba[off] = Math.round(Math.min(255, Math.max(0, (accR * invSub2 / outA) * 255)));
        rgba[off + 1] = Math.round(Math.min(255, Math.max(0, (accG * invSub2 / outA) * 255)));
        rgba[off + 2] = Math.round(Math.min(255, Math.max(0, (accB * invSub2 / outA) * 255)));
        rgba[off + 3] = Math.round(Math.min(255, Math.max(0, outA * 255)));
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

const densities = [
  ['mipmap-mdpi', 48, 108],
  ['mipmap-hdpi', 72, 162],
  ['mipmap-xhdpi', 96, 216],
  ['mipmap-xxhdpi', 144, 324],
  ['mipmap-xxxhdpi', 192, 432],
];

let count = 0;
for (const [folder, legacySize, adaptiveSize] of densities) {
  writeFileSync(join(androidRoot, `${folder}/ic_launcher.png`), renderVariant(legacySize, 'launcher'));
  writeFileSync(join(androidRoot, `${folder}/ic_launcher_round.png`), renderVariant(legacySize, 'round'));
  writeFileSync(join(androidRoot, `${folder}/ic_launcher_foreground.png`), renderVariant(adaptiveSize, 'foreground'));
  count += 3;
}
console.log(`OK: generated ${count} Android Pierścień launcher icons under ${androidRoot}`);
