// App icon, concept A "Pierścień" (owner decision 06.12.2026): the Windows icon files are generated from the SVG
// masters in src-tauri/icons/source by generate-icons.mjs. These checks keep the files the build and MSIX packaging
// read in the shape they expect (right pixel sizes, RGBA PNG, an icon.ico with PNG frames from 16 to 256 px) and
// sample pixels of the decoded images, so a file that reverts to an older icon fails even with the right structure.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inflateSync } from 'node:zlib';

const icons = new URL('../src-tauri/icons/', import.meta.url);
const read = (name) => readFileSync(new URL(name, icons));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngInfo(buf, name) {
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${name} is not a PNG`);
  assert.equal(buf.toString('latin1', 12, 16), 'IHDR', `${name}: IHDR must come first`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colourType: buf[25], interlace: buf[28] };
}

/** Decodes an 8-bit RGBA, non-interlaced PNG (the only kind the generator writes) into RGBA bytes. */
function decodeRgba(buf, name) {
  const info = pngInfo(buf, name);
  assert.deepEqual([info.bitDepth, info.colourType, info.interlace], [8, 6, 0], `${name}: 8-bit RGBA, not interlaced`);
  const idat = [];
  for (let at = 8; at < buf.length;) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT') idat.push(buf.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const { width, height } = info;
  const stride = width * 4;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? out[y * stride + x - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else assert.equal(filter, 0, `${name}: unknown PNG filter ${filter}`);
      out[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, pixel: (x, y) => [...out.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)] };
}

const expected = {
  '32x32.png': 32,
  '64x64.png': 64,
  '128x128.png': 128,
  '128x128@2x.png': 256,
  'icon.png': 512,
  'Square30x30Logo.png': 30,
  'Square44x44Logo.png': 44,
  'Square71x71Logo.png': 71,
  'Square89x89Logo.png': 89,
  'Square107x107Logo.png': 107,
  'Square142x142Logo.png': 142,
  'Square150x150Logo.png': 150,
  'Square284x284Logo.png': 284,
  'Square310x310Logo.png': 310,
  'StoreLogo.png': 50,
};

function icoFrames(ico) {
  assert.equal(ico.readUInt16LE(0), 0, 'reserved');
  assert.equal(ico.readUInt16LE(2), 1, 'type 1 = icon');
  const frames = [];
  for (let i = 0; i < ico.readUInt16LE(4); i += 1) {
    const at = 6 + 16 * i;
    const size = ico[at] || 256;
    const length = ico.readUInt32LE(at + 8);
    const offset = ico.readUInt32LE(at + 12);
    assert.ok(offset + length <= ico.length, `frame ${size} lies inside the file`);
    frames.push({ size, height: ico[at + 1] || 256, planes: ico.readUInt16LE(at + 4), bpp: ico.readUInt16LE(at + 6), png: ico.subarray(offset, offset + length) });
  }
  return frames;
}

test('every Windows icon PNG has its exact pixel size and an alpha channel', () => {
  for (const [name, size] of Object.entries(expected)) {
    const info = pngInfo(read(name), name);
    assert.deepEqual([info.width, info.height], [size, size], `${name} size`);
    assert.equal(info.colourType, 6, `${name} must be RGBA (colour type 6)`);
    assert.equal(info.bitDepth, 8, `${name} bit depth`);
  }
});

test('the MSIX package logos named in the manifest template exist with the expected sizes', () => {
  const manifest = readFileSync(new URL('../packaging/msix/AppxManifest.template.xml', import.meta.url), 'utf8');
  const logos = [...manifest.matchAll(/Assets\\([\w.]+\.png)/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(logos)].sort(), ['Square150x150Logo.png', 'Square44x44Logo.png', 'StoreLogo.png']);
  for (const name of logos) assert.ok(name in expected, `${name} is checked for size`);
});

test('icon.ico holds 32-bit RGBA PNG frames for 16, 24, 32, 48, 64 and 256 px', () => {
  const frames = icoFrames(read('icon.ico'));
  for (const frame of frames) {
    assert.equal(frame.height, frame.size, `frame ${frame.size} is square`);
    assert.equal(frame.planes, 1, `frame ${frame.size} planes`);
    assert.equal(frame.bpp, 32, `frame ${frame.size} bits per pixel`);
    const info = pngInfo(frame.png, `icon.ico frame ${frame.size}`);
    assert.deepEqual([info.width, info.height], [frame.size, frame.size], `icon.ico frame ${frame.size} size`);
    assert.deepEqual([info.bitDepth, info.colourType], [8, 6], `icon.ico frame ${frame.size} is 8-bit RGBA`);
  }
  assert.deepEqual(frames.map((f) => f.size), [16, 24, 32, 48, 64, 256]);
});

// Concept A on the 48-unit grid of the masters: transparent corner, white ring (3 o'clock point), Teal Glint dot
// (centre at 24 − r/√2) and the Midnight plate in the middle of the ring.
const near = (actual, target, tolerance, label) => {
  const distance = Math.max(...target.map((v, i) => Math.abs(actual[i] - v)));
  assert.ok(distance <= tolerance, `${label}: rgba(${actual.join(', ')}) is not within ${tolerance} of rgba(${target.join(', ')})`);
};
function assertConceptA(image, label, { dot, ringX, tolerance }) {
  const at = (u, v) => image.pixel(Math.floor((u / 48) * image.width), Math.floor((v / 48) * image.height));
  assert.equal(at(0.2, 0.2)[3], 0, `${label}: corner is transparent`);
  near(at(dot, dot), [0x1b, 0xb5, 0xb2, 255], tolerance, `${label}: Teal Glint dot`);
  near(at(ringX, 24), [255, 255, 255, 255], tolerance, `${label}: white ring`);
  const [r, g, b, a] = at(24, 24);
  assert.equal(a, 255, `${label}: plate is opaque`);
  assert.ok(r < 48 && g >= 40 && g <= 90 && b >= 45 && b <= 100 && b >= r, `${label}: Midnight plate, got rgb(${r}, ${g}, ${b})`);
}

test('the icons show concept A: Teal Glint dot, white ring and Midnight plate', () => {
  const large = { dot: 15.161, ringX: 36.5, tolerance: 16 };
  for (const name of ['icon.png', '128x128@2x.png', 'Square150x150Logo.png', 'StoreLogo.png', 'Square44x44Logo.png']) {
    assertConceptA(decodeRgba(read(name), name), name, large);
  }
  const frames = icoFrames(read('icon.ico'));
  const frame = (size) => decodeRgba(frames.find((f) => f.size === size).png, `icon.ico ${size}`);
  assertConceptA(frame(256), 'icon.ico 256', large);
  assertConceptA(frame(48), 'icon.ico 48', large);
  // 16 and 24 px come from the small master (ring radius 12, dot at 15.515).
  const small = { dot: 15.515, ringX: 36, tolerance: 16 };
  assertConceptA(frame(24), 'icon.ico 24', small);
  assertConceptA(frame(16), 'icon.ico 16', small);
});

test('the SVG masters keep the approved concept A palette', () => {
  for (const name of ['source/app-large.svg', 'source/app-small.svg']) {
    const svg = read(name).toString('utf8');
    assert.match(svg, /viewBox="0 0 48 48"/, `${name} grid`);
    assert.match(svg, /#1bb5b2/i, `${name}: Teal Glint dot`);
    assert.match(svg, /stroke="#ffffff"/i, `${name}: white ring`);
  }
});
