import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const pluginRoot = new URL('../src-tauri/plugins/android-companion/', import.meta.url);

test('Android companion plugin declares foreground service and both widgets cleanly', () => {
  const cargo = readFileSync(new URL('Cargo.toml', pluginRoot), 'utf8');
  assert.match(cargo, /name\s*=\s*"tauri-plugin-tm-companion"/);
  assert.match(cargo, /links\s*=\s*"tauri-plugin-tm-companion"/);

  const manifest = readFileSync(new URL('android/src/main/AndroidManifest.xml', pluginRoot), 'utf8');
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_SPECIAL_USE/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /pl\.tracker\.companion\.TimerForegroundService/);
  assert.match(manifest, /android:foregroundServiceType="specialUse"/);
  assert.match(manifest, /android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);
  assert.match(manifest, /pl\.tracker\.companion\.TimerActionReceiver/);
  assert.match(manifest, /pl\.tracker\.companion\.TrackerCompactWidgetProvider/);
  assert.match(manifest, /pl\.tracker\.companion\.TrackerQuickStartWidgetProvider/);
});

test('Android companion Night and Light resources, layouts, and permissions exist', () => {
  const colorsLight = readFileSync(new URL('android/src/main/res/values/colors.xml', pluginRoot), 'utf8');
  const colorsDark = readFileSync(new URL('android/src/main/res/values-night/colors.xml', pluginRoot), 'utf8');
  assert.match(colorsLight, /tm_widget_surface/);
  assert.match(colorsDark, /tm_widget_surface/);
  assert.notEqual(colorsLight, colorsDark);

  const requiredRes = [
    'android/src/main/res/layout/tm_widget_compact.xml',
    'android/src/main/res/layout/tm_widget_quickstart.xml',
    'android/src/main/res/xml/tm_widget_compact_info.xml',
    'android/src/main/res/xml/tm_widget_quickstart_info.xml',
    'android/src/main/res/drawable/tm_stat_timer.xml',
    'android/src/main/res/drawable/tm_widget_bg.xml',
    'android/src/main/res/drawable/tm_widget_bg_running.xml',
    'android/src/main/res/drawable/tm_widget_dot.xml',
  ];
  for (const rel of requiredRes) {
    assert.ok(existsSync(new URL(rel, pluginRoot)), `Missing companion resource: ${rel}`);
  }

  const conf = JSON.parse(readFileSync(new URL('src-tauri/tauri.conf.json', root), 'utf8'));
  assert.equal(conf.bundle?.android?.versionCode, 1002);

  const caps = JSON.parse(readFileSync(new URL('src-tauri/capabilities/mobile.json', root), 'utf8'));
  assert.ok(caps.permissions.includes('tm-companion:default'));
});
