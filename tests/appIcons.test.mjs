// App icon, concept A "Pierścień" (owner decision 06.12.2026): the Windows icon files are generated from the SVG
// masters in src-tauri/icons/source by generate-icons.mjs. These checks keep the files the build and MSIX packaging
// read in the shape they expect: right pixel sizes, RGBA PNG, and an icon.ico with PNG frames from 16 to 256 px.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const icons = new URL('../src-tauri/icons/', import.meta.url);
const read = (name) => readFileSync(new URL(name, icons));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngInfo(buf, name) {
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${name} is not a PNG`);
  assert.equal(buf.toString('latin1', 12, 16), 'IHDR', `${name}: IHDR must come first`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colourType: buf[25] };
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

test('icon.ico holds PNG frames for 16, 24, 32, 48, 64 and 256 px', () => {
  const ico = read('icon.ico');
  assert.equal(ico.readUInt16LE(0), 0, 'reserved');
  assert.equal(ico.readUInt16LE(2), 1, 'type 1 = icon');
  const count = ico.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const at = 6 + 16 * i;
    const declared = ico[at] || 256;
    assert.equal(ico[at + 1] || 256, declared, 'square frame');
    const length = ico.readUInt32LE(at + 8);
    const offset = ico.readUInt32LE(at + 12);
    assert.ok(offset + length <= ico.length, `frame ${declared} lies inside the file`);
    const info = pngInfo(ico.subarray(offset, offset + length), `icon.ico frame ${declared}`);
    assert.deepEqual([info.width, info.height], [declared, declared], `icon.ico frame ${declared} size`);
    sizes.push(declared);
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 256]);
});

test('the SVG masters keep the approved concept A palette', () => {
  for (const name of ['source/app-large.svg', 'source/app-small.svg']) {
    const svg = read(name).toString('utf8');
    assert.match(svg, /viewBox="0 0 48 48"/, `${name} grid`);
    assert.match(svg, /#1bb5b2/i, `${name}: Teal Glint dot`);
    assert.match(svg, /stroke="#ffffff"/i, `${name}: white ring`);
  }
});
