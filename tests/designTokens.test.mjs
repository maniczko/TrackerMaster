// UIQ-03/04/06/13: one Quiet Precision token set, WCAG AA contrast of token pairs and minimum font sizes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const appCss = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
const miniCss = readFileSync(new URL('../src/miniTimer.css', import.meta.url), 'utf8');
const withoutComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');

function rootBlock(css) {
  const start = css.indexOf(':root {');
  assert.ok(start >= 0, 'app.css must define the tokens in a :root block');
  const end = css.indexOf('\n}', start);
  return { block: css.slice(start, end), rest: css.slice(0, start) + css.slice(end) };
}
const { block: root, rest: appOutsideLight } = rootBlock(withoutComments(appCss));
const tokens = new Map([...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
// Premium phase 5: the dark theme is the second (and only other) token block; raw colours may live in these two only.
function darkBlock(css) {
  const start = css.indexOf(":root[data-theme='dark'] {");
  assert.ok(start >= 0, "app.css must define the dark theme in a :root[data-theme='dark'] block");
  const end = css.indexOf('\n}', start);
  return { block: css.slice(start, end), rest: css.slice(0, start) + css.slice(end) };
}
const { block: dark, rest: appOutsideRoot } = darkBlock(appOutsideLight);
const darkTokens = new Map([...tokens, ...[...dark.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])]);

function resolve(name, seen = new Set()) {
  assert.ok(tokens.has(name), `Missing token ${name}`);
  assert.ok(!seen.has(name), `Token cycle at ${name}`);
  seen.add(name);
  const value = tokens.get(name);
  const reference = value.match(/^var\((--[\w-]+)\)$/);
  return reference ? resolve(reference[1], seen) : value;
}
function hex(name) {
  const value = resolve(name).toLowerCase();
  assert.match(value, /^#[0-9a-f]{6}$/, `${name} must resolve to a 6-digit hex colour`);
  return value;
}
function luminance(value) {
  const channels = [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16) / 255)
    .map(channel => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
export function contrast(foreground, background) {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test('brand palette matches Quiet Precision (D13-A)', () => {
  assert.equal(hex('--tm-midnight'), '#102b34');
  assert.equal(hex('--tm-deep-teal'), '#326e71');
  assert.equal(hex('--tm-teal-glint'), '#1bb5b2');
  assert.equal(hex('--tm-ivory'), '#f4f2ea');
  assert.equal(hex('--tm-canvas'), '#f6f7f4');
  assert.equal(hex('--color-accent'), '#326e71');
  assert.equal(hex('--color-text'), '#102b34');
  assert.equal(hex('--color-bg'), '#f6f7f4');
});

const surfaces = ['--color-bg', '--color-surface', '--color-surface-muted', '--color-accent-soft'];
const textPairs = [
  ...['--color-text', '--color-text-muted', '--color-accent-strong', '--color-accent']
    .flatMap(foreground => surfaces.map(background => [foreground, background])),
  ['--color-on-accent', '--color-accent'],
  ['--color-on-accent', '--color-accent-strong'],
  ['--color-on-accent', '--color-danger'],
  ['--color-on-accent', '--color-danger-strong'],
  ['--color-on-stop', '--color-stop'],
  ['--color-on-stop', '--color-stop-strong'],
  ['--color-success-text', '--color-success-bg'],
  ['--color-warning-text', '--color-warning-bg'],
  ['--color-error-text', '--color-error-bg'],
  ['--color-pending-text', '--color-pending-bg'],
  ['--color-text', '--color-pending-bg'],
];
// Control boundaries, focus indicator and meaningful non-text marks need 3:1 (WCAG 1.4.11).
const nonTextPairs = [
  ['--color-border-control', '--color-surface'],
  ['--color-border-control', '--color-bg'],
  ['--color-focus', '--color-surface'],
  ['--color-focus', '--color-bg'],
  ['--color-focus', '--color-surface-muted'],
  ['--color-focus', '--color-accent-soft'],
  ['--color-accent', '--color-surface'],
  ['--color-accent', '--color-bg'],
  ['--color-stop', '--color-surface'],
  ['--color-stop', '--color-bg'],
  ['--color-pending-border', '--color-pending-bg'],
  ['--color-pending-border', '--color-surface'],
  ['--color-error-text', '--color-error-bg'],
];

test('text token pairs meet WCAG AA 4.5:1', () => {
  const failures = textPairs.map(([fg, bg]) => [fg, bg, contrast(hex(fg), hex(bg))]).filter(([, , ratio]) => ratio < 4.5);
  assert.deepEqual(failures, []);
});

test('control, focus and icon token pairs meet WCAG AA 3:1', () => {
  const failures = nonTextPairs.map(([fg, bg]) => [fg, bg, contrast(hex(fg), hex(bg))]).filter(([, , ratio]) => ratio < 3);
  assert.deepEqual(failures, []);
});

test('report of measured pairs', () => {
  for (const [fg, bg] of [...textPairs, ...nonTextPairs]) {
    console.log(`${fg} on ${bg}: ${contrast(hex(fg), hex(bg)).toFixed(2)}:1`);
  }
});

function hue(value) {
  const [r, g, b] = [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16) / 255);
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (!delta) return 0;
  const sector = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return (sector * 60 + 360) % 360;
}
const hueDistance = (a, b) => { const d = Math.abs(hue(a) - hue(b)) % 360; return Math.min(d, 360 - d); };

test('Stop is a warm coral, distinct from the irreversible danger action (PO decision)', () => {
  for (const stop of ['--color-stop', '--color-stop-strong']) {
    const ratio = contrast(hex('--color-on-stop'), hex(stop));
    const distance = hueDistance(hex(stop), hex('--color-danger'));
    console.log(`${stop} ${hex(stop)}: hue ${hue(hex(stop)).toFixed(1)}°, white ${ratio.toFixed(2)}:1, ` +
      `danger ${hex('--color-danger')} hue ${hue(hex('--color-danger')).toFixed(1)}°, distance ${distance.toFixed(1)}°`);
    assert.equal(hex('--color-on-stop'), '#ffffff');
    assert.ok(ratio >= 4.5, `${stop}: white icon/text contrast ${ratio.toFixed(2)} < 4.5`);
    assert.ok(distance >= 8, `${stop}: hue distance to danger ${distance.toFixed(1)}° < 8°`);
    assert.ok(hue(hex(stop)) >= 12 && hue(hex(stop)) <= 20, `${stop}: hue is outside the coral/terracotta range`);
  }
});

test('Teal Glint is decoration only, never text', () => {
  assert.ok(contrast(hex('--tm-teal-glint'), hex('--color-surface')) < 4.5, 'Glint is not a text colour on light surfaces');
  for (const css of [appOutsideRoot, withoutComments(miniCss)]) {
    assert.doesNotMatch(css, /(?:^|[;{\s])color\s*:\s*var\(--(?:color-decor|tm-teal-glint)\)/);
  }
});

test('raw colours exist only in the :root token block; the mini timer has no palette of its own', () => {
  assert.deepEqual(appOutsideRoot.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], []);
  const mini = withoutComments(miniCss);
  assert.deepEqual(mini.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], []);
  const functionalColour = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi;
  assert.deepEqual(appOutsideRoot.match(functionalColour) ?? [], [], 'rgba()/hsl() colours belong in :root tokens');
  assert.deepEqual(mini.match(functionalColour) ?? [], [], 'the mini timer uses shadow and colour tokens only');
  assert.deepEqual(mini.match(/--[\w-]+\s*:/g) ?? [], [], 'miniTimer.css must not define its own custom properties');
  assert.deepEqual(appOutsideRoot.match(/--[\w-]+\s*:/g) ?? [], [], 'tokens are defined only in :root');
});

test('one offline font family', () => {
  assert.match(resolve('--font-sans'), /^'Segoe UI Variable Text', 'Segoe UI', system-ui/);
  assert.doesNotMatch(appCss + miniCss, /@import|@font-face|fonts\.googleapis|url\(/i, 'no font is loaded from the network or files');
  for (const css of [appOutsideRoot, withoutComments(miniCss)]) {
    for (const [, value] of css.matchAll(/font-family\s*:\s*([^;}]+)/g)) assert.equal(value.trim(), 'var(--font-sans)');
    for (const [, value] of css.matchAll(/(?:^|[;{\s])font\s*:\s*([^;}]+)/g)) {
      assert.ok(value.trim() === 'inherit' || value.includes('var(--font-sans)'), `font shorthand must use --font-sans: ${value}`);
    }
  }
});

test('font sizes are at least 12px (helper text) and controls at least 14px', () => {
  const px = value => {
    const tokenValue = value.match(/^var\((--[\w-]+)\)$/);
    const resolved = tokenValue ? resolve(tokenValue[1]) : value;
    const match = resolved.match(/^([\d.]+)(px|rem)$/);
    assert.ok(match, `Unsupported font size ${value}`);
    return Number(match[1]) * (match[2] === 'rem' ? 16 : 1);
  };
  for (const [name, value] of tokens) if (name.startsWith('--text-')) assert.ok(px(value) >= 12, `${name} is below 12px`);
  assert.ok(px('var(--text-sm)') >= 14, 'control and label size must be at least 14px');
  const sizes = [];
  for (const css of [appOutsideRoot, withoutComments(miniCss)]) {
    for (const [, value] of css.matchAll(/font-size\s*:\s*([^;}]+)/g)) sizes.push(value.trim());
    for (const [, value] of css.matchAll(/(?:^|[;{\s])font\s*:\s*(?:\d{3}\s+)?(var\([^)]+\)|[\d.]+(?:px|rem))\//g)) sizes.push(value.trim());
  }
  // `font-size: 0` only hides the decorative pill label on narrow windows; the dot remains.
  const small = sizes.filter(value => value !== '0' && px(value) < 12);
  assert.deepEqual(small, []);
  assert.ok(sizes.length > 20, 'font sizes were found');
});

test('eight decorative project colours and quiet icons keep at least 3:1 on every widget background', () => {
  const backgrounds = ['--color-surface', '--color-bg', '--color-surface-muted', '--color-accent-soft'];
  const colours = Array.from({ length: 8 }, (_, index) => `--project-${index + 1}`);
  assert.equal(new Set(colours.map(hex)).size, 8, 'project colours are distinct');
  assert.ok(!tokens.has('--project-9'), 'exactly eight project colours');
  for (const name of [...colours, '--color-icon-quiet']) {
    const lowest = Math.min(...backgrounds.map(background => contrast(hex(name), hex(background))));
    console.log(`${name} ${hex(name)}: lowest contrast ${lowest.toFixed(2)}:1`);
    assert.ok(lowest >= 3, `${name} is below 3:1 on a widget background`);
  }
  for (const name of colours) {
    assert.ok(hueDistance(hex(name), hex('--color-stop')) >= 15, `${name} must not look like the coral Stop`);
  }
  for (let slot = 1; slot <= 8; slot++) {
    assert.match(miniCss, new RegExp(`\\.qp-dot\\[data-project-colour='${slot}'\\] \\{ background: var\\(--project-${slot}\\); \\}`));
    const soft = `--project-${slot}-soft`;
    assert.ok(contrast(hex('--color-text'), hex(soft)) >= 4.5, `--color-text on ${soft} below 4.5:1`);
    assert.ok(contrast(hex('--color-text-muted'), hex(soft)) >= 4.5, `--color-text-muted on ${soft} below 4.5:1`);
    assert.ok(contrast(hex(`--project-${slot}`), hex(soft)) >= 3, `--project-${slot} border on ${soft} below 3:1`);
  }
});

test('mini timer motion is short and disabled for reduced motion', () => {
  for (const name of ['--motion-fast', '--motion-press']) {
    const ms = parseFloat(resolve(name));
    assert.match(resolve(name), /^\d+ms$/);
    assert.ok(ms >= 120 && ms <= 150, `${name} must be 120–150 ms`);
  }
  assert.match(miniCss, /@media \(prefers-reduced-motion: reduce\) \{\s*\.qp-mini \*, \.qp-mini \*::before \{ transition: none !important; animation: none !important; \}/);
  const toolRules = [...withoutComments(miniCss).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => /\.qp-(?:tools|icon|bar)\b/.test(selector));
  assert.ok(toolRules.length >= 3, 'tool rules were found');
  for (const [, selector, body] of toolRules) {
    assert.doesNotMatch(body, /opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)|visibility\s*:\s*hidden|display\s*:\s*none/,
      `toolbar must stay visible at rest: ${selector.trim()}`);
  }
});

test('control sizing tokens follow UIQ-05', () => {
  assert.ok(parseFloat(resolve('--control-h')) >= 40);
  assert.ok(parseFloat(resolve('--control-h-sm')) >= 24);
  assert.match(miniCss, /\.qp-toggle \{ width: 48px; height: 48px; border-radius: 50%;/);
  for (const name of ['--space-1', '--space-2', '--space-3', '--space-4', '--space-5', '--space-6', '--space-8']) {
    assert.equal(parseFloat(resolve(name)) % 4, 0, `${name} is not on the 4px grid`);
  }
});

// Premium phase 5 (mockup 06): the dark theme meets the same WCAG AA pairs as the light one.
function darkHex(name, seen = new Set()) {
  assert.ok(darkTokens.has(name), `Missing token ${name}`);
  assert.ok(!seen.has(name), `Token cycle at ${name}`);
  seen.add(name);
  const value = darkTokens.get(name);
  const reference = value.match(/^var\((--[\w-]+)\)$/);
  if (reference) return darkHex(reference[1], seen);
  assert.match(value.toLowerCase(), /^#[0-9a-f]{6}$/, `${name} must resolve to a 6-digit hex colour in the dark theme`);
  return value.toLowerCase();
}

test('dark theme: text pairs 4.5:1, controls, focus and marks 3:1', () => {
  const text = textPairs.map(([fg, bg]) => [fg, bg, contrast(darkHex(fg), darkHex(bg))]).filter(([, , ratio]) => ratio < 4.5);
  const marks = nonTextPairs.map(([fg, bg]) => [fg, bg, contrast(darkHex(fg), darkHex(bg))]).filter(([, , ratio]) => ratio < 3);
  assert.deepEqual([...text, ...marks], []);
  assert.ok(contrast(darkHex('--color-text'), darkHex('--color-bg')) >= 7, 'body text is comfortably readable');
});

test('dark theme: only colours change, every dark value overrides an existing light token', () => {
  const own = [...dark.matchAll(/(--[\w-]+)\s*:/g)].map(([, name]) => name);
  assert.ok(own.length > 40, 'a full dark set');
  assert.deepEqual(own.filter(name => !tokens.has(name)), [], 'no token exists only in the dark theme');
  assert.deepEqual(own.filter(name => /^--(?:space|radius|text|control|font|motion)-/.test(name)), [], 'sizes, spacing and motion are shared');
  assert.match(dark, /color-scheme:\s*dark/);
});

test('dark theme: project colours are the light ones lightened by 26 % and keep 3:1; soft tints keep text 4.5:1', () => {
  const lighten = value => '#' + [1, 3, 5].map(index => Math.round(255 * 0.26 + parseInt(value.slice(index, index + 2), 16) * 0.74).toString(16).padStart(2, '0')).join('');
  const backgrounds = ['--color-surface', '--color-bg', '--color-surface-muted', '--color-accent-soft'];
  for (let slot = 1; slot <= 8; slot++) {
    const name = `--project-${slot}`;
    assert.equal(darkHex(name), lighten(hex(name)), `${name} is the light colour + 26 %`);
    const lowest = Math.min(...backgrounds.map(background => contrast(darkHex(name), darkHex(background))));
    assert.ok(lowest >= 3, `${name} below 3:1 on a dark background (${lowest.toFixed(2)})`);
    const soft = `${name}-soft`;
    assert.ok(contrast(darkHex('--color-text'), darkHex(soft)) >= 4.5, `--color-text on ${soft}`);
    assert.ok(contrast(darkHex('--color-text-muted'), darkHex(soft)) >= 4.5, `--color-text-muted on ${soft}`);
    assert.ok(contrast(darkHex(name), darkHex(soft)) >= 3, `${name} border on ${soft}`);
  }
  assert.ok(Math.min(...backgrounds.map(background => contrast(darkHex('--color-icon-quiet'), darkHex(background)))) >= 3, 'quiet icons 3:1');
});

test('dark theme: Stop stays a coral apart from danger, with its own readable icon colour', () => {
  for (const stop of ['--color-stop', '--color-stop-strong']) {
    assert.ok(contrast(darkHex('--color-on-stop'), darkHex(stop)) >= 4.5, `${stop} icon contrast`);
    assert.ok(contrast(darkHex(stop), darkHex('--color-surface')) >= 3, `${stop} on surface`);
    assert.ok(hue(darkHex(stop)) >= 12 && hue(darkHex(stop)) <= 20, `${stop} hue ${hue(darkHex(stop)).toFixed(1)}`);
    assert.ok(hueDistance(darkHex(stop), darkHex('--color-danger')) >= 8, `${stop} vs danger`);
  }
});
