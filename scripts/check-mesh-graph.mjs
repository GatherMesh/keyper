// Run with node scripts/check-mesh-graph.mjs. Render the actual Vue template
// against local telemetry snapshots without connecting to Firebase.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { compileScript, parse } from '@vue/compiler-sfc';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

const file = new URL('../src/components/GatewayGraph.vue', import.meta.url);
const { descriptor } = parse(readFileSync(file, 'utf8'), { filename: file.pathname });
const script = compileScript(descriptor, { id: 'test', inlineTemplate: true });
const { outputText } = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const imports = {
  vue,
  '@vueuse/core': { useResizeObserver() {} },
  './KpSignalBars.vue': { __esModule: true, default: () => null },
};
const component = {};
new Function('require', 'exports', outputText)((name) => {
  assert.ok(name in imports, 'Unexpected import ' + name);
  return imports[name];
}, component);

const relays = ['North', 'East', 'West'].map((id) => ({
  id,
  name: id,
  lockCount: 0,
  status: 'online',
  meshMode: 'mesh_wifi',
  settings: { meshMode: 'mesh_wifi' },
  ssid: 'Office',
  rssi: -45,
}));
const leaf = {
  id: 'Door',
  name: 'Door',
  lockCount: 1,
  status: 'online',
  meshMode: 'mesh_only',
  settings: { meshMode: 'mesh_only', meshParent: 'North', meshBackups: ['East', 'West'] },
  meshVia: 'North',
  rssi: -52,
  meshPaths: [
    { id: 'North', channel: 1, rssi: -52, reachable: true },
    { id: 'East', channel: 6, rssi: -64, reachable: true },
    { id: 'West', channel: 11, reachable: false },
  ],
};
async function render() {
  const app = vue.createSSRApp(component.default, {
    gateways: [...relays, leaf],
    locks: [
      {
        lock: { id: 'lock', name: 'Testbench' },
        connections: [{ gatewayId: leaf.id, rssi: -59, stale: false }],
      },
    ],
  });
  app.component('q-icon', () => null);
  const html = await renderToString(app);
  assert.equal(html.match(/class="device gateway-node/g)?.length, 4);
  assert.match(html, /Testbench/);
  return html;
}

let html = await render();
assert.match(html, /1 active · 2 backup/);
assert.match(html, /Active ESP-NOW/);
assert.match(html, /Backup · -64 dBm/);
assert.match(html, /Backup · Down/);
assert.doesNotMatch(html, /Change pending/);
leaf.meshVia = 'East';
leaf.rssi = -64;
relays[0].status = 'offline';
html = await render();
assert.match(html, /Active · East · Ch 6 · -64 dBm/);
assert.match(html, /Backup · Offline/);
assert.doesNotMatch(html, /Change pending/);
leaf.settings.meshBackups = [];
assert.match(await render(), /Change pending/);
// An old, single-relay satellite reports only meshVia.
leaf.meshVia = 'North';
delete leaf.meshPaths;
relays[0].status = 'online';
html = await render();
assert.match(html, /1 active · 0 backup/);
assert.doesNotMatch(html, /Change pending/);
console.log('Gateway Graph failover, backup readings, offline and legacy paths passed');
