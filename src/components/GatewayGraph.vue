<template>
  <div class="kp-card overflow-hidden">
    <div class="graph-head">
      <div>
        <strong>{{ online }} of {{ gateways.length }} gateways online</strong>
        <span class="summary">{{ paths }} active · {{ backups }} backup</span>
        <span class="summary">{{ locks.length }} {{ locks.length === 1 ? 'lock' : 'locks' }}</span>
      </div>
      <div class="legend">
        <span>WiFi</span><span class="mesh">Active ESP-NOW</span><span class="backup">Backup</span
        ><span class="ble">Bluetooth</span><span class="stale">Last known</span>
      </div>
    </div>
    <div v-if="!gateways.length && !locks.length" class="q-pa-lg">
      No gateways have checked in yet.
    </div>
    <div
      v-else
      ref="viewport"
      class="viewport"
      tabindex="0"
      aria-label="Gateway and lock signal paths"
    >
      <div
        class="network"
        :style="{ width: layout.width + 'px', height: layout.height + 'px', zoom }"
      >
        <svg aria-hidden="true" :width="layout.width" :height="layout.height">
          <g
            v-for="line in layout.lines"
            :key="line.id"
            :class="[line.style, { secondary: line.secondary }]"
          >
            <title v-if="line.title">{{ line.title }}</title>
            <path :d="line.path" />
            <circle :cx="line.x" :cy="line.y" r="3" />
            <g
              v-if="line.reading"
              class="edge-reading"
              :transform="`translate(${line.reading.x} ${line.reading.y})`"
            >
              <rect
                :x="line.backup ? -56 : -34"
                y="-9"
                :width="line.backup ? 112 : 68"
                height="18"
                rx="5"
              />
              <text text-anchor="middle" dominant-baseline="central">{{ line.reading.text }}</text>
            </g>
          </g>
        </svg>
        <div v-if="layout.rootY" class="cloud" :style="{ top: layout.rootY + 'px' }">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
            <path d="M6 19a5 5 0 0 1-.7-10 7 7 0 0 1 13.5 1A4.5 4.5 0 0 1 18 19Z" />
          </svg>
          Keyper
        </div>
        <div
          v-for="node in layout.infrastructure"
          :key="node.id"
          class="infrastructure"
          :class="node.kind === 'Network' ? 'network-node' : 'ap-node'"
          :style="{ left: node.x + 'px', top: node.y + 'px' }"
          :title="node.label"
        >
          <span class="node-kind">
            <q-icon :name="node.kind === 'Network' ? 'lan' : 'wifi'" size="17px" />
            {{ node.kind }}
          </span>
          <strong>{{ node.label }}</strong>
        </div>
        <template v-for="{ g, x, y, link } in layout.nodes" :key="g.id">
          <div
            v-if="link"
            class="link"
            :class="link"
            :style="{ left: x - 148 + 'px', top: y + 'px' }"
          >
            <span>{{
              g.meshVia ? (link === 'stale' ? 'ESP-NOW' : 'Active ESP-NOW') : 'WiFi'
            }}</span>
            <span v-if="link !== 'stale' && g.rssi < 0" class="reading">
              <KpSignalBars :rssi="g.rssi" /> {{ g.rssi }} dBm
            </span>
            <span v-else>{{ link === 'stale' ? 'Last known' : 'No reading' }}</span>
          </div>
          <button
            type="button"
            class="device gateway-node"
            :class="{ offline: g.status === 'offline' }"
            :style="{ left: x + 'px', top: y + 'px' }"
            :title="gatewayTitle(g)"
            @click="emit('open', g.id)"
          >
            <span class="name">
              <span class="node-icon"><q-icon name="router" size="18px" /></span>
              <span class="ellipsis">{{ g.name || g.id }}</span
              ><span aria-hidden="true" class="arrow">›</span>
            </span>
            <span class="details">
              <i class="status-dot" />
              <span class="ellipsis">
                Gateway ·
                {{
                  g.status === 'offline'
                    ? 'Offline'
                    : g.meshVia
                      ? 'Mesh only'
                      : g.meshMode === 'mesh_wifi'
                        ? 'Relay'
                        : 'WiFi'
                }}
                <template v-if="g.meshChannel"> · Ch {{ g.meshChannel }}</template>
              </span>
            </span>
            <span>
              {{ g.lockCount }} {{ g.lockCount === 1 ? 'lock' : 'locks' }} ·
              <span v-if="pending(g)" class="pending">Change pending</span>
              <span v-else-if="!link">{{
                g.meshVia ? 'Relay unavailable' : 'Awaiting uplink'
              }}</span>
              <span v-else>{{ g.meshVia ? relayName(g.meshVia) : g.ssid || g.ip || g.id }}</span>
            </span>
          </button>
        </template>
        <button
          v-for="{ entry, x, y } in layout.lockNodes"
          :key="entry.lock.id"
          type="button"
          class="device lock"
          :class="{ offline: entry.lock.status === 'offline', low: entry.lock.status === 'low' }"
          :style="{ left: x + 'px', top: y + 'px' }"
          :title="lockTitle(entry)"
          @click="emit('openLock', entry.lock.id)"
        >
          <span class="name">
            <span class="node-icon"><q-icon name="lock" size="18px" /></span>
            <span class="ellipsis">{{ entry.lock.name || entry.lock.mac || entry.lock.id }}</span>
            <span aria-hidden="true" class="arrow">›</span>
          </span>
          <span class="details">
            <i class="status-dot" />
            <span class="ellipsis">
              Lock ·
              {{
                entry.lock.adopted === false
                  ? 'Unadopted'
                  : entry.lock.status === 'offline'
                    ? 'Offline'
                    : entry.lock.status === 'low'
                      ? 'Battery low'
                      : 'Online'
              }}
            </span>
          </span>
          <span
            v-if="entry.connections[0]?.rssi != null && entry.connections[0].rssi < 0"
            class="lock-reading"
          >
            <KpSignalBars :rssi="entry.connections[0].rssi" :offline="entry.connections[0].stale" />
            {{ entry.connections[0].rssi }} dBm
            <template v-if="entry.connections[0].stale"> · Last known</template>
            <template v-else-if="entry.connections.length > 1">
              · {{ entry.connections.length }} gateways</template
            >
          </span>
          <span v-else>{{
            !entry.connections.length
              ? 'No gateway sighting'
              : entry.connections[0]?.rssi === null
                ? 'Assigned gateway'
                : 'No RSSI'
          }}</span>
        </button>
      </div>
    </div>
    <div v-if="gateways.length || locks.length" class="footer">
      <span v-if="available && available < layout.width * zoom"
        >Scroll sideways to see all paths.
      </span>
      <span v-if="backups">Dashed backup paths show the last relay probe. </span>
      Bluetooth links show sightings from the last hour, the last known route or an assigned
      gateway. Select a gateway or lock for details.
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import type { Gateway, Lock } from '@/data/access-control';
import KpSignalBars from './KpSignalBars.vue';

type Node = Gateway & { lockCount: number };
type LockConnection = { gatewayId: string; rssi: number | null; stale: boolean };
type GraphLock = { lock: Lock; connections: LockConnection[] };
const props = defineProps<{ gateways: Node[]; locks: GraphLock[] }>();
const emit = defineEmits<{ open: [id: string]; openLock: [id: string] }>();
const viewport = ref<HTMLElement>();
const available = ref(0);
useResizeObserver(viewport, ([entry]) => {
  if (!entry || entry.contentRect.width === available.value) return;
  // Scaling changes the container height. Apply it outside the observer's delivery cycle.
  requestAnimationFrame(() => {
    available.value = entry.contentRect.width;
  });
});
// Fit tablet widths and keep narrower touch screens pannable at a readable scale.
const zoom = computed(() => Math.min(1, Math.max(0.84, available.value / layout.value.width)));
const online = computed(() => props.gateways.filter((g) => g.status !== 'offline').length);
const paths = computed(() => layout.value.lines.filter((l) => l.style === 'mesh').length);
const backups = computed(() => layout.value.lines.filter((l) => l.backup).length);
const relayName = (id: string) => props.gateways.find((g) => g.id === id)?.name || id;
const rssiLabel = (rssi: number | null) => (rssi != null && rssi < 0 ? `${rssi} dBm` : 'No RSSI');
function connectionTitle(connection: LockConnection) {
  const name = relayName(connection.gatewayId);
  if (connection.rssi === null) return `${name} (assigned)`;
  return `${name}: ${rssiLabel(connection.rssi)}${connection.stale ? ' (last known)' : ''}`;
}
function lockTitle(entry: GraphLock) {
  return [
    entry.lock.name || entry.lock.mac || entry.lock.id,
    ...entry.connections.map(connectionTitle),
  ].join('\n');
}
function gatewayTitle(g: Gateway) {
  const lines = [g.name || g.id];
  for (const p of g.meshPaths ?? []) {
    const role = p.id === g.meshVia ? 'Active' : 'Backup';
    lines.push(`${role} · ${relayName(p.id)} · Ch ${p.channel} · ${probeLabel(p)}`);
  }
  return lines.join('\n');
}
function probeLabel(p: NonNullable<Gateway['meshPaths']>[number]) {
  if (p.reachable === false) return 'Unavailable';
  return p.rssi ? `${p.rssi} dBm` : 'Unchecked';
}
function pending(g: Gateway) {
  const desired = [g.settings?.meshParent, ...(g.settings?.meshBackups ?? [])];
  const installed = g.meshPaths?.map((p) => p.id) ?? [g.meshVia];
  return (
    (g.settings?.meshMode ?? 'wifi') !== (g.meshMode ?? 'wifi') ||
    (g.settings?.meshMode === 'mesh_only' &&
      (!g.meshVia ||
        !desired.includes(g.meshVia) ||
        desired.length !== installed.length ||
        desired.some((id, i) => id !== installed[i])))
  );
}

// Networks and their APs each span the vertical bands of their direct gateways
// and locks. A shared lock occupies a single row alongside its strongest route.
// Only reported routes draw edges. Missing parents and cycles stay visible.
const layout = computed(() => {
  type Link = 'wifi' | 'mesh' | 'ble' | 'stale' | 'backup';
  const nodes: { g: Node; x: number; y: number; link: string }[] = [];
  const lockNodes: { entry: GraphLock; x: number; y: number }[] = [];
  const infrastructure: { id: string; kind: string; label: string; x: number; y: number }[] = [];
  const lines: {
    id: string;
    x: number;
    y: number;
    path: string;
    style: Link;
    secondary?: boolean;
    backup?: boolean;
    title?: string;
    reading?: { x: number; y: number; text: string };
  }[] = [];
  const roots = props.gateways.filter(
    (g) => !g.meshVia && g.meshMode !== 'mesh_only' && (g.ip || g.ssid || g.meshMode),
  );
  const networks = new Map<string, Map<string, Node[]>>();
  for (const g of roots) {
    const ssid = g.ssid || '';
    const aps = networks.get(ssid) ?? new Map<string, Node[]>();
    // Without a reported BSSID, we cannot infer that two gateways share an AP.
    const ap = g.bssid ? `bssid:${g.bssid}` : `gateway:${g.id}`;
    const group = aps.get(ap) ?? [];
    group.push(g);
    aps.set(ap, group);
    networks.set(ssid, aps);
  }
  const children = new Map<string, Node[]>();
  for (const g of props.gateways) {
    if (!g.meshVia) continue;
    const group = children.get(g.meshVia) ?? [];
    group.push(g);
    children.set(g.meshVia, group);
  }
  const locksByGateway = new Map<string, GraphLock[]>();
  const connected = new Set<string>();
  for (const entry of props.locks) {
    for (const connection of entry.connections) connected.add(connection.gatewayId);
    const primary = entry.connections[0]?.gatewayId;
    if (!primary) continue;
    const group = locksByGateway.get(primary) ?? [];
    group.push(entry);
    locksByGateway.set(primary, group);
  }
  const step = 108;
  const networkX = 176;
  const apX = 392;
  const gatewayX = 728;
  const satelliteX = 1100;
  const infrastructureWidth = 160;
  const deviceWidth = 196;
  const hasSatellites = roots.some((g) => children.get(g.id)?.length);
  const lastGatewayX = hasSatellites ? satelliteX : roots.length ? gatewayX : 20;
  const lockX = props.gateways.length ? lastGatewayX + deviceWidth + 176 : 20;
  const readingStep = 22;
  const lockHeight = (entry: GraphLock) =>
    Math.max(step, 24 + entry.connections.length * readingStep);
  const lockBand = (g: Node) =>
    Math.max(
      step,
      (locksByGateway.get(g.id) ?? []).reduce((n, entry) => n + lockHeight(entry), 0),
    );
  const rootBand = (g: Node) => {
    const satellites = children.get(g.id) ?? [];
    const satelliteHeight = satellites.reduce((n, child) => n + lockBand(child), 0);
    return satelliteHeight && !connected.has(g.id)
      ? satelliteHeight
      : lockBand(g) + satelliteHeight;
  };
  const bandHeight = (gateways: Node[]) => gateways.reduce((n, g) => n + rootBand(g), 0);
  const rootY = roots.length ? 20 + bandHeight(roots) / 2 : 0;
  let top = 20;
  const width = (props.locks.length ? lockX : lastGatewayX) + deviceWidth + 20;
  const placed = new Set<string>();
  function addLine(id: string, start: number, fromY: number, x: number, y: number, style: Link) {
    const turn = start + 30;
    const bend = Math.sign(y - fromY) * Math.min(12, Math.abs(y - fromY) / 2);
    lines.push({
      id,
      x,
      y,
      style,
      path: `M ${start} ${fromY} H ${turn - 12} Q ${turn} ${fromY} ${turn} ${fromY + bend} V ${y - bend} Q ${turn} ${y} ${turn + 12} ${y} H ${x}`,
    });
  }
  function addGateway(
    g: Node,
    x: number,
    y: number,
    parent?: { x: number; y: number; offline?: boolean },
  ) {
    const link = !parent
      ? ''
      : parent.offline || g.status === 'offline'
        ? 'stale'
        : g.meshVia
          ? 'mesh'
          : 'wifi';
    nodes.push({ g, x, y, link });
    placed.add(g.id);
    if (parent && link) addLine(`gateway:${g.id}`, parent.x, parent.y, x, y, link);
  }
  function addLocks(g: Node, startY: number) {
    let lockTop = startY;
    for (const entry of locksByGateway.get(g.id) ?? []) {
      const height = lockHeight(entry);
      lockNodes.push({ entry, x: lockX, y: lockTop + height / 2 });
      lockTop += height;
    }
  }
  const uplinkStyle = (gateways: Node[]): Link =>
    gateways.every((g) => g.status === 'offline') ? 'stale' : 'wifi';
  for (const [ssid, aps] of networks) {
    const gateways = [...aps.values()].flat();
    const networkY = top + bandHeight(gateways) / 2;
    const networkId = `network:${ssid}`;
    infrastructure.push({
      id: networkId,
      kind: 'Network',
      label: ssid || 'SSID not reported',
      x: networkX,
      y: networkY,
    });
    addLine(networkId, 120, rootY, networkX, networkY, uplinkStyle(gateways));
    for (const [ap, group] of aps) {
      const apY = top + bandHeight(group) / 2;
      const apId = JSON.stringify([ssid, ap]);
      infrastructure.push({
        id: apId,
        kind: 'WiFi AP',
        label: group[0]?.bssid || 'MAC not reported',
        x: apX,
        y: apY,
      });
      addLine(apId, networkX + infrastructureWidth, networkY, apX, apY, uplinkStyle(group));
      for (const g of group) {
        const satellites = children.get(g.id) ?? [];
        const h = rootBand(g);
        // Reserve space for a relay's own lock links before laying out its
        // satellites, so those links can pass through the satellite column.
        const ownBand = satellites.length && !connected.has(g.id) ? 0 : lockBand(g);
        const center = top + (ownBand || h) / 2;
        addGateway(g, gatewayX, center, { x: apX + infrastructureWidth, y: apY });
        addLocks(g, top);
        let satelliteTop = top + ownBand;
        for (const child of satellites) {
          const childHeight = lockBand(child);
          addGateway(child, satelliteX, satelliteTop + childHeight / 2, {
            x: gatewayX + deviceWidth,
            y: center,
            offline: g.status === 'offline',
          });
          addLocks(child, satelliteTop);
          satelliteTop += childHeight;
        }
        top += h;
      }
    }
  }
  for (const g of props.gateways) {
    if (placed.has(g.id)) continue;
    const h = lockBand(g);
    addGateway(g, roots.length ? gatewayX : 20, top + h / 2);
    addLocks(g, top);
    top += h;
  }
  for (const entry of props.locks) {
    if (entry.connections[0]) continue;
    lockNodes.push({ entry, x: lockX, y: top + step / 2 });
    top += step;
  }
  const gatewayNodes = new Map(nodes.map((node) => [node.g.id, node]));
  for (const { g, x, y } of nodes) {
    if (!g.meshVia || x !== satelliteX) continue;
    const alternatives = (g.meshPaths ?? []).filter((p) => p.id !== g.meshVia);
    for (const [i, p] of alternatives.entries()) {
      const source = gatewayNodes.get(p.id);
      if (!source || source.x !== gatewayX) continue;
      const stale =
        source.g.status === 'offline' || g.status === 'offline' || p.reachable === false;
      const label =
        source.g.status === 'offline'
          ? 'Offline'
          : g.status === 'offline'
            ? 'Last known'
            : probeLabel(p);
      const offset = alternatives.length === 1 ? Math.sign(source.y - y) || 1 : i ? 1 : -1;
      const end = y + offset * 36;
      const start = source.x + deviceWidth;
      const from = source.y + (Math.sign(y - source.y) || offset) * 26;
      lines.push({
        id: JSON.stringify(['backup', g.id, p.id]),
        x,
        y: end,
        backup: true,
        style: stale ? 'stale' : 'backup',
        title: `Backup · ${relayName(p.id)} → ${g.name} · Ch ${p.channel} · ${label}`,
        reading: {
          x: x - 65,
          y: end,
          text: 'Backup · ' + (label === 'Unavailable' ? 'Down' : label),
        },
        path: `M ${start} ${from} C ${start + 32} ${from} ${start + 22} ${end} ${x - 122} ${end} H ${x}`,
      });
    }
  }
  for (const { entry, x, y } of lockNodes) {
    for (const [i, connection] of entry.connections.entries()) {
      const gateway = gatewayNodes.get(connection.gatewayId);
      if (!gateway) continue;
      const start = gateway.x + deviceWidth;
      const curveStart = lastGatewayX + deviceWidth + 18;
      const labelX = x - 54;
      const labelY = y + (i - (entry.connections.length - 1) / 2) * readingStep;
      const curveEnd = x - 94;
      const middle = (curveStart + curveEnd) / 2;
      lines.push({
        id: JSON.stringify(['lock', entry.lock.id, connection.gatewayId]),
        x,
        y,
        style: connection.stale ? 'stale' : 'ble',
        secondary: i > 0,
        title: connectionTitle(connection),
        reading: {
          x: labelX,
          y: labelY,
          text: rssiLabel(connection.rssi),
        },
        path: `M ${start} ${gateway.y} H ${curveStart} C ${middle} ${gateway.y} ${middle} ${labelY} ${curveEnd} ${labelY} H ${x - 16} Q ${x - 8} ${labelY} ${x} ${y}`,
      });
    }
  }
  return { nodes, infrastructure, lockNodes, lines, rootY, width, height: top + 20 };
});
</script>

<style scoped>
.graph-head,
.legend,
.legend span,
.name,
.cloud,
.reading {
  display: flex;
  align-items: center;
  gap: 7px;
}
.graph-head {
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 16px 20px;
  font-size: 13px;
}
.summary,
.legend,
.footer {
  color: var(--kp-muted);
  font-size: 12px;
}
.summary {
  margin-left: 14px;
}
.legend {
  gap: 15px;
}
.legend span::before {
  content: '';
  width: 18px;
  border-top: 2px solid var(--wire);
}
.viewport {
  --wire: #31846d;
  max-height: 75vh;
  overflow: auto;
  background: radial-gradient(#dce4df 0.85px, transparent 1px) 0 0 / 16px 16px #f8faf8;
  border-block: 1px solid var(--kp-line);
}
.graph-head {
  --wire: #31846d;
}
.mesh {
  --wire: #5267b0;
}
.backup {
  --wire: #087d89;
}
.legend .backup::before {
  border-top-style: dashed;
}
.backup path {
  stroke-dasharray: 7 4;
}
.backup .edge-reading text {
  fill: #08646c;
}
.backup .edge-reading rect {
  fill: #edfbfc;
}
.ble {
  --wire: #a06a28;
}
.stale {
  --wire: #a2aaa6;
}
.legend .stale::before {
  border-top-style: dashed;
}
.network {
  position: relative;
  margin: auto;
}
.network > svg path {
  fill: none;
  stroke: var(--wire);
  stroke-width: 1.8;
}
.secondary path,
.secondary circle {
  opacity: 0.4;
}
.edge-reading rect {
  fill: #fffdf8;
  stroke: var(--wire);
  stroke-width: 1;
}
.edge-reading text {
  fill: #754911;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.stale .edge-reading text {
  fill: #606c65;
}
circle {
  fill: var(--wire);
}
.stale path {
  stroke-dasharray: 4 5;
}
.device,
.cloud,
.infrastructure,
.link {
  position: absolute;
  transform: translateY(-50%);
}
.cloud {
  justify-content: center;
  left: 20px;
  width: 100px;
  height: 48px;
  border-radius: 13px;
  color: white;
  font-weight: 600;
  background: #244c43;
}
.network-node {
  --node-accent: #19775f;
  --node-border: #b3dacf;
  --node-bg: #effaf6;
  --node-icon-bg: #d5eee4;
}
.ap-node {
  --node-accent: #266da8;
  --node-border: #b4d1e9;
  --node-bg: #eff6fd;
  --node-icon-bg: #d7eaf9;
}
.gateway-node {
  --node-accent: #6946a3;
  --node-border: #d0c1ea;
  --node-bg: #f6f2fc;
  --node-icon-bg: #e7dcf7;
}
.lock {
  --node-accent: #a56a18;
  --node-border: #ead0a3;
  --node-bg: #fff8eb;
  --node-icon-bg: #f6e2bd;
}
.infrastructure,
.device {
  background: var(--node-bg);
  border: 1px solid var(--node-border);
  border-left: 4px solid var(--node-accent);
  border-radius: 12px;
  box-shadow: 0 2px 4px #16332309;
}
.infrastructure {
  display: grid;
  align-content: center;
  gap: 3px;
  width: 160px;
  height: 64px;
  padding: 10px 12px;
  color: var(--kp-muted);
  font-size: 11.5px;
}
.node-kind {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--node-accent);
  font-weight: 600;
}
.infrastructure strong {
  color: var(--kp-ink-2);
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.device {
  display: grid;
  width: 196px;
  height: 86px;
  padding: 8px 10px;
  text-align: left;
  cursor: pointer;
  color: var(--kp-muted);
  font-size: 11.5px;
}
.device:hover,
.device:focus-visible {
  border-color: var(--node-accent);
  box-shadow: 0 3px 12px #16332318;
}
.device > span {
  min-width: 0;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.name {
  font-weight: 600;
  color: var(--kp-ink-2);
  font-size: 13px;
}
.name .ellipsis,
.details .ellipsis {
  min-width: 0;
}
.node-icon {
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
  display: inline-grid;
  place-items: center;
  color: var(--node-accent);
  background: var(--node-icon-bg);
  border-radius: 6px;
}
.details {
  display: flex;
  align-items: center;
  gap: 5px;
}
.status-dot {
  height: 8px;
  flex: 0 0 8px;
  border-radius: 50%;
  background: var(--kp-green);
}
.name .arrow {
  font-size: 17px;
  line-height: 1;
  margin-left: auto;
}
.offline .status-dot {
  background: var(--kp-faint);
}
.low .status-dot {
  background: var(--kp-amber);
}
.lock-reading {
  display: flex;
  align-items: center;
  gap: 5px;
  font-variant-numeric: tabular-nums;
}
.pending {
  color: var(--kp-amber);
}
.link {
  display: grid;
  gap: 15px;
  width: 148px;
  text-align: center;
  font-size: 11px;
  color: var(--kp-muted);
}
.link > span:first-child {
  font-weight: 600;
  color: var(--wire);
}
.reading {
  justify-content: center;
  gap: 5px;
  font-variant-numeric: tabular-nums;
}
.footer {
  padding: 12px 20px;
}
</style>
