<template>
  <div>
    <!-- ── Organisation ───────────────────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mb-lg" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Organisation</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Set this site's timezone. Gateways adjust lock clocks for daylight saving during the
        daily sync from 03:00 local time. Passage-mode schedules keep their configured local hours
        after the sync. Unreachable locks keep the old clock time until they reconnect.
      </div>
      <div class="row q-col-gutter-md">
        <div class="col-12">
          <label class="kp-flabel" for="site-timezone">Site timezone</label>
          <input id="site-timezone" v-model="timezone" type="text" class="kp-input kp-mono" list="kp-tz-list" placeholder="Australia/Brisbane" />
          <datalist id="kp-tz-list">
            <option v-for="tz in timezones" :key="tz" :value="tz" />
          </datalist>
        </div>
      </div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-top: 12px">
        Admins receive a warning email three days before a daylight-saving change, from 08:00
        local time. Configure Resend below to enable delivery. Gateway firmware must support
        site timezones. Access windows and the 08:00 daily Slack post also use this timezone.
      </div>
      <div class="row q-pt-md">
        <q-btn
          unelevated
          no-caps
          color="primary"
          label="Save organisation"
          :loading="orgSaving"
          @click="saveOrg"
        />
      </div>
    </div>

    <!-- ── Resend (email) ─────────────────────────────────────────────── -->
    <div class="kp-card q-pa-lg" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Resend</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Email delivery via <a href="https://resend.com" target="_blank" rel="noopener">Resend</a>,
        including daylight-saving warnings to this site's administrators.
      </div>
      <div class="row q-col-gutter-md">
        <div class="col-12">
          <label class="kp-flabel">API key</label>
          <input
            v-model="apiKey"
            type="password"
            autocomplete="off"
            class="kp-input kp-mono"
            placeholder="re_…"
          />
        </div>
        <div class="col-12">
          <label class="kp-flabel">From address</label>
          <input
            v-model="fromAddress"
            type="text"
            class="kp-input"
            placeholder="Keyper &lt;codes@yourdomain.com&gt;"
          />
        </div>
      </div>
      <div style="font-size: 11.5px; color: var(--kp-faint); margin-top: 10px">
        The from address must be on a domain verified in your Resend dashboard.
      </div>
      <div class="row q-pt-md">
        <q-btn
          unelevated
          no-caps
          color="primary"
          label="Save configuration"
          :loading="saving"
          @click="save"
        />
      </div>
    </div>

    <!-- ── Access logs (scheduled pull) ────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Access logs</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        How often every adopted lock's unread access records are pulled by the gateways and
        written to the Logs page. Stored in <code class="kp-mono">config/accessLogs</code>.
        You can always pull one lock on demand from its detail page.
      </div>
      <label class="kp-flabel">Pull every</label>
      <q-option-group
        v-model="logsInterval"
        type="radio"
        dense
        :options="[
          { label: 'Manual only', value: 0 },
          { label: 'Hour', value: 1 },
          { label: '6 hours', value: 6 },
          { label: 'Day', value: 24 },
        ]"
      />
      <div class="row q-pt-md">
        <q-btn
          unelevated
          no-caps
          color="primary"
          label="Save configuration"
          :loading="logsSaving"
          @click="saveLogs"
        />
      </div>
    </div>

    <!-- ── MCP (AI assistant access) ───────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">MCP</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Connect an AI assistant (Claude, etc.) to Keyper. Add this URL as a custom connector /
        MCP server — the API key is embedded in it, so treat it like a password. Tools: list
        locks &amp; gateways, gateway logs, op queues, what's on each lock, access logs, unlock,
        create/delete codes.
      </div>
      <template v-if="mcpUrl">
        <label class="kp-flabel">Server URL</label>
        <div class="row items-center no-wrap q-gutter-x-sm">
          <input :value="mcpUrl" type="text" readonly class="kp-input kp-mono col" @focus="($event.target as HTMLInputElement).select()" />
          <q-btn flat dense no-caps icon="content_copy" label="Copy" @click="copyMcp" />
        </div>
        <div style="font-size: 11.5px; color: var(--kp-faint); margin-top: 10px">
          Uses your first API key. Revoke it on the API Keys page to cut the assistant off.
        </div>
      </template>
      <div v-else style="font-size: 12px; color: var(--kp-muted)">
        Mint an API key on the <router-link to="/api">API Keys</router-link> page first.
      </div>
    </div>

    <!-- ── Slack (daily codes post) ────────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Slack</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Posts the currently-active access codes to a Slack channel. Stored in
        <code class="kp-mono">config/slack</code>, read server-side. The Slack app needs the
        <code class="kp-mono">chat:write</code> scope and the bot must be invited to the channel.
      </div>
      <div class="row q-col-gutter-md">
        <div class="col-12">
          <label class="kp-flabel">Bot token</label>
          <input
            v-model="slackToken"
            type="password"
            autocomplete="off"
            class="kp-input kp-mono"
            placeholder="xoxb-…"
          />
        </div>
        <div class="col-12">
          <label class="kp-flabel">Channel</label>
          <input
            v-model="slackChannel"
            type="text"
            class="kp-input kp-mono"
            placeholder="C0123456789 or #door-codes"
          />
        </div>
      </div>
      <div class="q-mt-md">
        <label class="kp-flabel">When to post</label>
        <q-option-group
          v-model="slackMode"
          type="radio"
          dense
          :options="[
            { label: 'Daily at 8:00', value: 'daily' },
            { label: 'When codes change (plus a daily catch-up if the list shifted)', value: 'onchange' },
          ]"
        />
      </div>
      <q-toggle v-model="slackEnabled" dense label="Posting enabled" class="q-mt-md" />
      <div class="row q-pt-md q-gutter-sm">
        <q-btn
          unelevated
          no-caps
          color="primary"
          label="Save configuration"
          :loading="slackSaving"
          @click="saveSlack"
        />
        <q-btn
          outline
          no-caps
          color="primary"
          label="Send test message"
          :loading="slackTesting"
          @click="sendSlackTest"
        />
      </div>
    </div>
    <!-- ── Flash a device over USB ──────────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Flash a device over USB</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        Load firmware onto a new or unresponsive gateway or card reader straight from this
        browser — nothing to install. Plug it into this computer with a USB <em>data</em> cable,
        pick the device, its board and a version, then choose its port in the prompt. The
        device keeps its saved settings unless you erase it.
      </div>
      <div v-if="!webSerial" style="font-size: 12px; color: var(--kp-muted)">
        USB flashing needs Chrome or Edge on a desktop computer.
      </div>
      <template v-else>
        <label class="kp-flabel">Device</label>
        <q-option-group
          v-model="flashProduct"
          type="radio"
          dense
          inline
          :disable="flashing"
          :options="[
            { label: 'Gateway', value: 'gateway' },
            { label: 'Card reader', value: 'cardreader' },
          ]"
        />
        <div v-if="!flashBoards.length" style="font-size: 12px; color: var(--kp-muted); margin-top: 12px">
          No USB-flashable {{ flashProduct === 'gateway' ? 'gateway' : 'card reader' }} firmware has
          been published yet (<code class="kp-mono">{{ flashProduct }}/deploy.sh</code>).
        </div>
        <div v-else class="row q-col-gutter-md q-mt-xs">
          <div class="col-6">
            <label class="kp-flabel">Board</label>
            <select v-model="flashBoard" class="kp-input kp-mono" :disabled="flashing">
              <option v-for="b in flashBoards" :key="b" :value="b">{{ b }}</option>
            </select>
          </div>
          <div class="col-6">
            <label class="kp-flabel">Version</label>
            <select v-model="flashVersion" class="kp-input kp-mono" :disabled="flashing">
              <option v-for="img in flashVersions" :key="img.version" :value="img.version">
                {{ img.version }}{{ img.notes ? ` — ${img.notes}` : '' }}
              </option>
            </select>
          </div>
        </div>
        <template v-if="flashBoards.length">
          <q-checkbox
            v-model="flashErase"
            dense
            class="q-mt-md"
            :disable="flashing"
            :label="
              flashProduct === 'gateway'
                ? 'Erase everything first — wipes the saved WiFi, name and API key, so the gateway reopens its setup portal'
                : 'Erase everything first — wipes the saved WiFi, name, webhook URL and mode (back to BLE keyboard)'
            "
          />
          <q-linear-progress v-if="flashing" :value="flashProgress" rounded size="6px" class="q-mt-md" />
          <div v-if="flashStatus" style="font-size: 12px; color: var(--kp-muted); margin-top: 10px">
            {{ flashStatus }}
          </div>
          <div class="row q-pt-md">
            <q-btn
              unelevated
              no-caps
              color="primary"
              label="Connect & flash"
              :loading="flashing"
              :disable="!flashVersion"
              @click="flashDevice"
            />
          </div>
        </template>
      </template>
    </div>

    <!-- ── Delete account ─────────────────────────────────────────────── -->
    <div class="kp-card q-pa-lg q-mt-md" style="max-width: 560px">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 4px">Delete account</div>
      <div style="font-size: 12px; color: var(--kp-muted); margin-bottom: 16px">
        <template v-if="lastOwner">
          You are the only Owner of this organisation, so deleting your account permanently deletes
          the organisation too: its locks, zones, users, bookings, codes, logs and every other
          administrator's account. Codes already programmed on physical locks stay on them until
          the locks are reset.
        </template>
        <template v-else>
          Permanently deletes your sign-in and profile and removes your master code from the locks.
          The organisation and its other administrators are not affected.
        </template>
        This cannot be undone.
      </div>
      <div class="row q-col-gutter-md">
        <div class="col-12 col-sm-6">
          <label class="kp-flabel">Type {{ auth.email }} to confirm</label>
          <input v-model="delConfirm" type="text" class="kp-input" autocomplete="off" autocapitalize="off" spellcheck="false" />
        </div>
        <div class="col-12 col-sm-6">
          <label class="kp-flabel">Password</label>
          <input v-model="delPassword" type="password" class="kp-input" autocomplete="current-password" />
        </div>
      </div>
      <div class="row q-pt-md">
        <q-btn
          unelevated
          no-caps
          color="negative"
          :label="lastOwner ? 'Delete account and organisation' : 'Delete account'"
          :loading="deleting"
          :disable="delConfirm.trim().toLowerCase() !== auth.email.toLowerCase() || !delPassword || auth.isPlatformAdmin"
          @click="removeAccount"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { useQuasar } from 'quasar';
import type { FlashSizeValues, Transport } from 'esptool-js';
import { orgRef, functions, API_BASE } from '@/services/firebase';
import { useDataStore } from '@/stores/data';
import { useAuthStore } from '@/stores/auth';
import { deleteMyAccount } from '@/services/account';

const $q = useQuasar();

// ── Organisation ───────────────────────────────────────────────────────────
const data = useDataStore();
const auth = useAuthStore();

// ── Delete account ──────────────────────────────────────────────────
// Wording only; the server re-derives the scope (functions/src/account.ts).
const lastOwner = computed(() => {
  const owns = (a: { role: string; superadmin?: boolean }) => a.role === 'Owner' || a.superadmin === true;
  const me = data.admins.find((a) => a.id === auth.uid);
  return !!me && owns(me) && !data.admins.some((a) => a.id !== auth.uid && owns(a));
});
const delConfirm = ref('');
const delPassword = ref('');
const deleting = ref(false);
async function removeAccount() {
  deleting.value = true;
  try {
    await deleteMyAccount(delPassword.value, lastOwner.value);
    $q.notify({ type: 'positive', message: 'Account deleted' });
  } catch (e) {
    const wrong = /wrong-password|invalid-credential/.test(String((e as { code?: string }).code));
    $q.notify(
      wrong
        ? { type: 'negative', message: 'Incorrect password' }
        : {
            type: 'negative',
            message: 'Could not delete account',
            caption: e instanceof Error ? e.message : String(e),
          },
    );
  } finally {
    deleting.value = false;
  }
}
const timezone = ref(data.orgDoc?.timezone ?? 'Australia/Brisbane');
watch(
  () => data.orgDoc?.timezone,
  (tz) => {
    timezone.value = tz || 'Australia/Brisbane';
  },
);
const timezones: string[] = Intl.supportedValuesOf('timeZone');
const orgSaving = ref(false);
async function saveOrg() {
  const tz = timezone.value.trim();
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    $q.notify({ type: 'negative', message: `Unknown timezone "${tz}"` });
    return;
  }
  orgSaving.value = true;
  try {
    await setDoc(orgRef(), { timezone: tz }, { merge: true });
    $q.notify({ type: 'positive', message: 'Organisation saved' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not save organisation',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    orgSaving.value = false;
  }
}
const resendConfigRef = doc(orgRef(), 'config', 'resend');

const apiKey = ref('');
const fromAddress = ref('');

// One-shot load — nothing else in the app consumes this doc, so no stream.
void getDoc(resendConfigRef).then((snap) => {
  const d = snap.data();
  if (!d) return;
  apiKey.value = typeof d.apiKey === 'string' ? d.apiKey : '';
  fromAddress.value = typeof d.fromAddress === 'string' ? d.fromAddress : '';
});

// ── Slack ──────────────────────────────────────────────────────────────────
const slackConfigRef = doc(orgRef(), 'config', 'slack');
const slackToken = ref('');
const slackChannel = ref('');
const slackEnabled = ref(true);
const slackMode = ref<'daily' | 'onchange'>('daily');

void getDoc(slackConfigRef).then((snap) => {
  const d = snap.data();
  if (!d) return;
  slackToken.value = typeof d.botToken === 'string' ? d.botToken : '';
  slackChannel.value = typeof d.channel === 'string' ? d.channel : '';
  slackEnabled.value = d.enabled !== false;
  slackMode.value = d.mode === 'onchange' ? 'onchange' : 'daily';
});

function persistSlack() {
  return setDoc(
    slackConfigRef,
    {
      botToken: slackToken.value.trim(),
      channel: slackChannel.value.trim(),
      enabled: slackEnabled.value,
      mode: slackMode.value,
    },
    { merge: true },
  );
}

// ── MCP ─────────────────────────────────────────────────────────────
const MCP_BASE = `${API_BASE}/mcp`;
const mcpUrl = computed(() => {
  const key = data.apiKeys[0]?.key;
  return key ? `${MCP_BASE}/${encodeURIComponent(key)}` : '';
});
async function copyMcp() {
  await navigator.clipboard.writeText(mcpUrl.value);
  $q.notify({ type: 'positive', message: 'MCP URL copied' });
}

// ── Access logs ─────────────────────────────────────────────────────
const logsConfigRef = doc(orgRef(), 'config', 'accessLogs');
const logsInterval = ref(0);
void getDoc(logsConfigRef).then((snap) => {
  const h = snap.data()?.intervalHours;
  logsInterval.value = typeof h === 'number' ? h : 0;
});
const logsSaving = ref(false);
async function saveLogs() {
  logsSaving.value = true;
  try {
    await setDoc(logsConfigRef, { intervalHours: logsInterval.value }, { merge: true });
    $q.notify({ type: 'positive', message: 'Access log schedule saved' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not save access log schedule',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    logsSaving.value = false;
  }
}

const slackSaving = ref(false);
async function saveSlack() {
  if (slackEnabled.value && (!slackToken.value.trim() || !slackChannel.value.trim())) {
    $q.notify({ type: 'negative', message: 'Bot token and channel are both required' });
    return;
  }
  slackSaving.value = true;
  try {
    await persistSlack();
    $q.notify({ type: 'positive', message: 'Slack config saved' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not save Slack config',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    slackSaving.value = false;
  }
}

// Saves the form first so the test exercises exactly what's on screen, then
// asks the server to post (the browser can't call Slack's API directly).
const slackTesting = ref(false);
async function sendSlackTest() {
  if (!slackToken.value.trim() || !slackChannel.value.trim()) {
    $q.notify({ type: 'negative', message: 'Bot token and channel are both required' });
    return;
  }
  slackTesting.value = true;
  try {
    await persistSlack();
    await httpsCallable(functions, 'slackTestPost')();
    $q.notify({ type: 'positive', message: 'Test message posted to Slack' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Test post failed',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    slackTesting.value = false;
  }
}

const saving = ref(false);
async function save() {
  if (!apiKey.value.trim() || !fromAddress.value.trim()) {
    $q.notify({ type: 'negative', message: 'API key and from address are both required' });
    return;
  }
  saving.value = true;
  try {
    await setDoc(
      resendConfigRef,
      { apiKey: apiKey.value.trim(), fromAddress: fromAddress.value.trim() },
      { merge: true },
    );
    $q.notify({ type: 'positive', message: 'Resend config saved' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not save Resend config',
      caption: e instanceof Error ? e.message : String(e),
    });
  } finally {
    saving.value = false;
  }
}
// ── Flash a device over USB ─────────────────────────────────────────────────
// Espressif's esptool, in the browser over Web Serial (Chrome/Edge desktop). We
// write the published factory image (bootloader + partition table + app, offset 0)
// but skip the NVS partition so the device keeps its config (gateway: WiFi / name /
// API key; card reader: WiFi / name / webhook / mode). NVS is at 0x9000–0xE000 in
// every partition table the firmware has shipped with (default.csv, min_spiffs.csv,
// huge_app.csv — see gateway/ and cardreader/ platformio.ini); otadata follows at
// 0xE000 and IS rewritten, so the device boots the freshly written slot.
const NVS_START = 0x9000;
const NVS_END = 0xe000;
// What esptool reports for each board key. A C6 image on a WROOM (or vice versa)
// bricks it, so a mismatch is refused before anything is written.
const BOARD_CHIP: Record<string, string> = {
  'esp32-wroom': 'ESP32',
  'esp32-c6': 'ESP32-C6',
  'cardreader-wroom': 'ESP32',
  'cardreader-c6': 'ESP32-C6',
};
const FLASH_BAUD = 460800; // drop to 230400 if a USB-UART bridge proves flaky

const webSerial = 'serial' in navigator;
// Catalog docs published before card readers existed carry no `product`: gateway.
const flashProduct = ref<'gateway' | 'cardreader'>('gateway');
const flashImages = computed(() =>
  data.firmwareImages.filter((i) => i.factoryObject && (i.product ?? 'gateway') === flashProduct.value),
);
const flashBoards = computed(() => [...new Set(flashImages.value.map((i) => i.board))]);
const flashBoard = ref('');
watch(
  flashBoards,
  (boards) => {
    if (!boards.includes(flashBoard.value)) flashBoard.value = boards[0] ?? '';
  },
  { immediate: true },
);
const flashVersions = computed(() => flashImages.value.filter((i) => i.board === flashBoard.value));
const flashVersion = ref('');
watch(
  flashVersions,
  (imgs) => {
    if (!imgs.some((i) => i.version === flashVersion.value)) flashVersion.value = imgs[0]?.version ?? '';
  },
  { immediate: true },
);
const flashErase = ref(false);
const flashing = ref(false);
const flashProgress = ref(0);
const flashStatus = ref('');

async function flashDevice() {
  flashing.value = true;
  flashProgress.value = 0;
  let transport: Transport | undefined;
  try {
    flashStatus.value = 'Choose the device’s port in the browser prompt…';
    const port = await navigator.serial.requestPort();

    flashStatus.value = 'Downloading firmware…';
    const [esptool, res] = await Promise.all([
      import('esptool-js'),
      httpsCallable<{ board: string; version: string }, { base64: string }>(functions, 'firmwareFactoryImage')({
        board: flashBoard.value,
        version: flashVersion.value,
      }),
    ]);
    const image = Uint8Array.from(atob(res.data.base64), (c) => c.charCodeAt(0));
    if (image.length <= NVS_END) throw new Error('Downloaded image is too small to be a factory image');

    flashStatus.value = 'Connecting… (if this sits here, hold the device’s BOOT button)';
    transport = new esptool.Transport(port, false);
    // Native USB-Serial/JTAG (C6 and friends, USB PID 0x1001): USB CDC has no real
    // baud rate, and esptool-js's baud change closes and reopens the port, after
    // which the stub never answers again ("Flash ID: 0"). Stay at the ROM baud there
    // — it's USB-speed regardless. A UART bridge (WROOM) gets the fast rate.
    const baudrate = transport.getPid() === 0x1001 ? 115200 : FLASH_BAUD;
    const loader = new esptool.ESPLoader({ transport, baudrate });
    // main() returns a description ("ESP32-C6 (revision 2)"); the bare name is on chip.
    await loader.main();
    const chip = loader.chip.CHIP_NAME;
    const want = BOARD_CHIP[flashBoard.value];
    if (want && chip !== want) {
      throw new Error(`This is an ${chip} board, not ${flashBoard.value} — pick the matching board`);
    }
    // esptool-js 0.6 has the C6's SPI_REG_BASE wrong (the C3's 0x60002000; the real
    // one is 0x60003000), so its flash-ID read pokes the wrong peripheral — hence the
    // bogus "Flash ID: 0" warning in main()'s log. Correct it before detecting the size.
    if (chip === 'ESP32-C6') loader.chip.SPI_REG_BASE = 0x60003000;
    // The size matters: the board files declare 8MB for the C6 devkit but the XIAO C6
    // has 4MB, and IDF refuses to boot a bootloader header that claims more flash than
    // the chip has (boot loop: "Detected size(4096k) smaller than ... header(8192k)").
    // PlatformIO's uploader patches that header byte on every serial flash; passing the
    // detected size to writeFlash makes esptool-js do the same — but only for the part
    // that starts exactly at the chip's bootloader offset, hence the slicing below.
    const flashSize = (await loader.detectFlashSize()) as FlashSizeValues;

    // Erase: wipe the whole chip, then write the full image (NVS comes back blank →
    // setup portal). Keep: write around NVS so the device keeps its config. Both start
    // at the bootloader offset (0 on the C6, 0x1000 on the classic ESP32 — the factory
    // image is 0xFF padding below it).
    flashStatus.value = flashErase.value ? 'Erasing, then writing firmware — don’t unplug…' : 'Writing firmware — don’t unplug…';
    const boot = loader.chip.BOOTLOADER_FLASH_OFFSET;
    const parts = flashErase.value
      ? [{ data: image.slice(boot), address: boot }]
      : [
          { data: image.slice(boot, NVS_START), address: boot },
          { data: image.slice(NVS_END), address: NVS_END },
        ];
    const total = parts.reduce((n, p) => n + p.data.length, 0);
    await loader.writeFlash({
      fileArray: parts,
      flashSize,
      flashMode: 'keep',
      flashFreq: 'keep',
      eraseAll: flashErase.value,
      compress: true,
      reportProgress: (i, written) => {
        flashProgress.value = ((i === 0 ? 0 : parts[0]!.data.length) + written) / total;
      },
    });
    await loader.after(); // hard-reset out of the bootloader into the new firmware
    flashStatus.value = 'Done — the device is rebooting into the new firmware.';
    $q.notify({ type: 'positive', message: `Flashed ${flashVersion.value}` });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    flashStatus.value = /No port selected/i.test(msg) ? '' : `Failed: ${msg}`;
    if (flashStatus.value) $q.notify({ type: 'negative', message: 'Flash failed', caption: msg });
  } finally {
    await transport?.disconnect().catch(() => {});
    flashing.value = false;
  }
}
</script>

<style scoped lang="scss">
.kp-flabel {
  display: block;
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-bottom: 6px;
}
.kp-input {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--kp-line);
  border-radius: 8px;
  font-size: 12px;
  background: var(--kp-surface);
  color: var(--kp-ink);
  outline: none;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.kp-input:focus {
  border-color: var(--kp-accent);
  box-shadow: 0 0 0 3px var(--kp-accent-border);
}
</style>
