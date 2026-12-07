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
  assert.match(manifest, /android\.permission\.VIBRATE/);
  assert.match(manifest, /android\.permission\.BIND_QUICK_SETTINGS_TILE/);
  assert.match(manifest, /pl\.tracker\.companion\.TimerForegroundService/);
  assert.match(manifest, /android:foregroundServiceType="specialUse"/);
  assert.match(manifest, /android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);
  assert.match(manifest, /pl\.tracker\.companion\.TrackerTileService/);
  assert.match(manifest, /pl\.tracker\.companion\.TimerActionReceiver/);
  assert.match(manifest, /pl\.tracker\.companion\.TrackerMiniWidgetProvider/);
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
    'android/src/main/res/layout/tm_widget_mini.xml',
    'android/src/main/res/layout/tm_widget_compact.xml',
    'android/src/main/res/layout/tm_widget_quickstart.xml',
    'android/src/main/res/xml/tm_widget_mini_info.xml',
    'android/src/main/res/xml/tm_widget_compact_info.xml',
    'android/src/main/res/xml/tm_widget_quickstart_info.xml',
    'android/src/main/res/drawable/tm_ic_add.xml',
    'android/src/main/res/drawable/tm_ic_star.xml',
    'android/src/main/res/drawable/tm_stat_timer.xml',
    'android/src/main/res/drawable/tm_widget_add_bg.xml',
    'android/src/main/res/drawable/tm_widget_bg.xml',
    'android/src/main/res/drawable/tm_widget_bg_pending.xml',
    'android/src/main/res/drawable/tm_widget_bg_running.xml',
    'android/src/main/res/drawable/tm_widget_dot.xml',
    'android/src/main/res/drawable/tm_widget_play_bg.xml',
    'android/src/main/res/drawable/tm_widget_row_bg.xml',
    'android/src/main/res/drawable/tm_widget_row_bg_running.xml',
    'android/src/main/res/drawable/tm_widget_row_play_bg.xml',
    'android/src/main/java/pl/tracker/companion/CompanionHaptics.kt',
    'android/src/main/java/pl/tracker/companion/TrackerMiniWidgetProvider.kt',
    'android/src/main/java/pl/tracker/companion/TrackerTileService.kt',
  ];
  for (const rel of requiredRes) {
    assert.ok(existsSync(new URL(rel, pluginRoot)), `Missing companion resource: ${rel}`);
  }

  const widgetBg = readFileSync(new URL('android/src/main/res/drawable/tm_widget_bg.xml', pluginRoot), 'utf8');
  assert.match(widgetBg, /22dp/);
  const playBg = readFileSync(new URL('android/src/main/res/drawable/tm_widget_play_bg.xml', pluginRoot), 'utf8');
  assert.match(playBg, /<ripple\b/);

  const compactLayout = readFileSync(new URL('android/src/main/res/layout/tm_widget_compact.xml', pluginRoot), 'utf8');
  assert.match(compactLayout, /widget_add_entry/);
  assert.match(compactLayout, /widget_main_action/);

  const quickLayout = readFileSync(new URL('android/src/main/res/layout/tm_widget_quickstart.xml', pluginRoot), 'utf8');
  assert.match(quickLayout, /SZYBKI START/);
  assert.match(quickLayout, /widget_row_5/);
  assert.match(quickLayout, /widget_row_star_1/);

  const quickProvider = readFileSync(new URL('android/src/main/java/pl/tracker/companion/TrackerQuickStartWidgetProvider.kt', pluginRoot), 'utf8');
  assert.match(quickProvider, /onAppWidgetOptionsChanged/);

  const tileKt = readFileSync(new URL('android/src/main/java/pl/tracker/companion/TrackerTileService.kt', pluginRoot), 'utf8');
  assert.match(tileKt, /UPSIDE_DOWN_CAKE/);
  assert.match(tileKt, /startActivityAndCollapse/);

  const fgsKt = readFileSync(new URL('android/src/main/java/pl/tracker/companion/TimerForegroundService.kt', pluginRoot), 'utf8');
  assert.match(fgsKt, /CompanionHost\.SHEET_ACTIVE/);

  const pluginKt = readFileSync(new URL('android/src/main/java/pl/tracker/companion/CompanionPlugin.kt', pluginRoot), 'utf8');
  assert.match(pluginKt, /onNewIntent/);
  assert.match(pluginKt, /emitOpenSheetToNative/);

  const libRs = readFileSync(new URL('src-tauri/src/lib.rs', root), 'utf8');
  assert.match(libRs, /mod favorites;/);
  assert.match(libRs, /fn take_pending_mobile_sheet\(/);
  assert.match(libRs, /fn toggle_favorite_preset\(/);
  assert.match(libRs, /fn start_favorite_timer\(/);
  assert.match(libRs, /take_pending_mobile_sheet/);

  const conf = JSON.parse(readFileSync(new URL('src-tauri/tauri.conf.json', root), 'utf8'));
  assert.equal(conf.bundle?.android?.versionCode, 1003);

  const caps = JSON.parse(readFileSync(new URL('src-tauri/capabilities/mobile.json', root), 'utf8'));
  assert.ok(caps.permissions.includes('tm-companion:default'));
});
