import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inflateSync } from 'node:zlib';

const androidRoot = new URL('../src-tauri/icons/android/', import.meta.url);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodeRgba(relPath) {
  const buf = readFileSync(new URL(relPath, androidRoot));
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${relPath} must be PNG`);
  assert.equal(buf.toString('latin1', 12, 16), 'IHDR', `${relPath} IHDR`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colourType = buf[25];
  const interlace = buf[28];
  assert.deepEqual([bitDepth, colourType, interlace], [8, 6, 0], `${relPath}: 8-bit RGBA`);

  const idat = [];
  for (let at = 8; at < buf.length;) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT') idat.push(buf.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? out[y * stride + x - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      let val = line[x];
      if (filter === 1) val += a;
      else if (filter === 2) val += b;
      else if (filter === 3) val += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        val += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else {
        assert.equal(filter, 0, `${relPath}: unsupported PNG filter ${filter}`);
      }
      out[y * stride + x] = val & 0xff;
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const off = (y * width + x) * 4;
      return [out[off], out[off + 1], out[off + 2], out[off + 3]];
    },
  };
}

const densities = [
  ['mipmap-mdpi', 48, 108],
  ['mipmap-hdpi', 72, 162],
  ['mipmap-xhdpi', 96, 216],
  ['mipmap-xxhdpi', 144, 324],
  ['mipmap-xxxhdpi', 192, 432],
];

test('Android adaptive background uses Deep Teal / Midnight plate color', () => {
  const xml = readFileSync(new URL('values/ic_launcher_background.xml', androidRoot), 'utf8');
  assert.match(xml, /#163C44/i);
});

test('Android launcher icons render Pierścień brand mark at exact mipmap densities', () => {
  for (const [folder, legacySize, adaptiveSize] of densities) {
    const launcher = decodeRgba(`${folder}/ic_launcher.png`);
    assert.deepEqual([launcher.width, launcher.height], [legacySize, legacySize]);
    assert.equal(launcher.pixel(0, 0)[3], 0, `${folder} ic_launcher corner transparent`);
    // Center is inside the Deep Teal/Midnight plate.
    const center = launcher.pixel(Math.floor(legacySize / 2), Math.floor(legacySize / 2));
    assert.ok(center[3] === 255 && center[2] > center[0], `${folder} center is deep teal plate`);
    // Upper-left teal glint dot at ~15.161/48.
    const dot = launcher.pixel(Math.round((15.161 / 48) * legacySize), Math.round((15.161 / 48) * legacySize));
    assert.ok(dot[3] === 255 && dot[1] > 150 && dot[2] > 150 && dot[0] < 60, `${folder} teal glint dot present`);
    // Bottom ring arc at (24, 36.5)/48 is bright white.
    const ring = launcher.pixel(Math.round(legacySize / 2), Math.round((36.5 / 48) * legacySize));
    assert.ok(ring[3] === 255 && ring[0] > 235 && ring[1] > 235 && ring[2] > 235, `${folder} white arc present`);

    const round = decodeRgba(`${folder}/ic_launcher_round.png`);
    assert.deepEqual([round.width, round.height], [legacySize, legacySize]);
    assert.equal(round.pixel(0, 0)[3], 0, `${folder} round corner transparent`);

    const fg = decodeRgba(`${folder}/ic_launcher_foreground.png`);
    assert.deepEqual([fg.width, fg.height], [adaptiveSize, adaptiveSize]);
    assert.equal(fg.pixel(0, 0)[3], 0, `${folder} foreground corner transparent`);
    assert.equal(fg.pixel(Math.floor(adaptiveSize / 2), Math.floor(adaptiveSize / 2))[3], 0, `${folder} foreground center stays transparent`);
    const fgDot = fg.pixel(Math.round((37.383 / 108) * adaptiveSize), Math.round((37.383 / 108) * adaptiveSize));
    assert.ok(fgDot[3] === 255 && fgDot[1] > 150 && fgDot[2] > 150 && fgDot[0] < 60, `${folder} foreground dot present`);
  }
});
