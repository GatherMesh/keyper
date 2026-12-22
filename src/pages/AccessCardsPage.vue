<template>
  <div style="max-width: 860px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Cards</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          :disable="deleting"
          label="+ Add cards"
          @click="startCreate"
        />
      </div>

      <div v-if="data.accessCards.length" class="row items-end q-pa-md" style="gap: 12px">
        <div class="col" style="min-width: 180px">
          <label for="card-tag-filter" class="kp-tag-label">Filter by tag</label>
          <select
            id="card-tag-filter"
            v-model="selectedTag"
            class="kp-tag-filter"
            :disabled="deleting"
          >
            <option value="">All cards</option>
            <option v-for="tag in tags" :key="tag" :value="tag">{{ tag }}</option>
          </select>
        </div>
        <q-btn
          v-if="selectedTag"
          flat
          no-caps
          color="negative"
          :label="
            deleting ? deleteProgress : `Delete all “${selectedTag}” (${filteredCards.length})`
          "
          :loading="deleting"
          :disable="deleting || !filteredCards.length"
          @click="confirmDeleteBatch"
        />
      </div>
      <div v-if="selectedTag && !filteredCards.length" class="kp-cards-empty">
        No cards with this tag. Choose All cards to see the remaining cards.
      </div>

      <div v-if="!data.accessCards.length" class="kp-cards-empty">
        No standalone cards yet. Add one — or paste a whole batch of UIDs — and apply them to any
        group of locks, independent of bookings.
      </div>

      <div v-for="c in filteredCards" :key="c.id" class="kp-cardrow row items-center no-wrap">
        <div class="col" style="min-width: 0">
          <div class="row items-center no-wrap" style="gap: 8px">
            <span class="kp-cardrow__name ellipsis">{{ c.name }}</span>
            <span class="kp-pill" :style="pillStyle(c)">
              <span class="kp-dot" :style="{ background: pillStyle(c).color }" />
              {{ statusOf(c) }}
            </span>
            <ProvisioningSummary
              :cred-id="accessCardCredId(c.id, c.rev)"
              :lock-ids="lockIdsOf(c)"
              :name="c.name"
            />
          </div>
          <div v-if="c.tag" class="kp-cardrow__tag">Tag: {{ c.tag }}</div>
          <div class="kp-cardrow__sub ellipsis">
            {{ windowLabel(c) }} · {{ lockIdsOf(c).length }} lock{{
              lockIdsOf(c).length === 1 ? '' : 's'
            }}
            <span class="kp-cardrow__locks">— {{ lockNames(c) }}</span>
          </div>
        </div>

        <div class="kp-mono kp-cardrow__uid">{{ uidToHex(c.uid) }}</div>

        <q-btn
          flat
          dense
          round
          icon="edit"
          size="sm"
          title="Edit"
          :disable="deleting"
          @click="startEdit(c)"
        />
        <q-btn
          flat
          dense
          round
          icon="delete_outline"
          size="sm"
          color="negative"
          title="Revoke & delete"
          :disable="deleting"
          @click="confirmDelete(c)"
        />
      </div>
    </div>

    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Fingerprints</div>
      </div>

      <div v-if="!data.fingerprints.length" class="kp-cards-empty">
        No fingerprints yet. Enrol one at the door: open a lock under Nearby Locks in the mobile app
        and tap “Add fingerprint”.
      </div>

      <div v-for="f in data.fingerprints" :key="f.id" class="kp-cardrow row items-center no-wrap">
        <div class="col" style="min-width: 0">
          <div class="row items-center no-wrap" style="gap: 8px">
            <span class="kp-cardrow__name ellipsis">{{ f.name }}</span>
            <span class="kp-pill" :style="pillStyle(f)">
              <span class="kp-dot" :style="{ background: pillStyle(f).color }" />
              {{ statusOf(f) }}
            </span>
            <ProvisioningSummary
              :cred-id="fingerprintCredId(f.id, f.rev)"
              :lock-ids="[f.lockId]"
              :name="f.name"
            />
          </div>
          <div class="kp-cardrow__sub ellipsis">
            {{ windowLabel(f) }} ·
            <span class="kp-cardrow__locks">{{ data.lockById(f.lockId)?.name ?? f.lockId }}</span>
          </div>
        </div>

        <div class="kp-mono kp-cardrow__uid">#{{ f.value }}</div>

        <q-btn
          flat
          dense
          round
          icon="delete_outline"
          size="sm"
          color="negative"
          title="Revoke & delete"
          @click="confirmDeleteFp(f)"
        />
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">How these work</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        Cards are MIFARE Classic UIDs provisioned directly onto a group of locks, in parallel to the
        booking-driven credentials. Gateways push each card to its locks on their next pass. Unlike
        codes, a card's validity window lives here rather than on the lock — when a card expires,
        the system queues its removal from every lock, so expiry takes effect on the gateways' next
        pass. Deleting a card removes it the same way.
      </div>
    </div>

    <AccessCardDialog v-model="dialogOpen" :editing="editing" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { deleteAccessCard, uidToHex } from '@/services/access-cards';
import { describeAccessHours } from '@/services/access-hours';
import { deleteFingerprint } from '@/services/fingerprints';
import { accessCardCredId, fingerprintCredId } from '@/services/provisioning';
import AccessCardDialog from '@/components/AccessCardDialog.vue';
import ProvisioningSummary from '@/components/ProvisioningSummary.vue';
import type { AccessCard, Fingerprint } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();

const dialogOpen = ref(false);
const editing = ref<AccessCard | null>(null);
const selectedTag = ref('');
const deleting = ref(false);
const deleteProgress = ref('');
const tags = computed(() =>
  [...new Set(data.accessCards.flatMap((c) => (c.tag ? [c.tag] : [])))].sort(),
);
const filteredCards = computed(() =>
  data.accessCards.filter((c) => !selectedTag.value || c.tag === selectedTag.value),
);

function confirmDeleteBatch() {
  if (deleting.value || !selectedTag.value || !filteredCards.value.length) return;
  const cards = [...filteredCards.value];
  $q.dialog({
    title: 'Revoke tagged cards',
    message: `Delete all ${cards.length} cards tagged “${selectedTag.value}”? They will be removed from their locks on the gateways' next pass.`,
    cancel: true,
    ok: {
      label: `Revoke & delete ${cards.length} cards`,
      color: 'negative',
      unelevated: true,
      noCaps: true,
    },
  }).onOk(() => {
    void removeBatch(cards);
  });
}

async function removeBatch(cards: AccessCard[]) {
  if (deleting.value) return;
  deleting.value = true;
  let removed = 0;
  try {
    for (const card of cards) {
      deleteProgress.value = `Deleting ${removed + 1} of ${cards.length}…`;
      await deleteAccessCard(card);
      removed++;
    }
    selectedTag.value = '';
    $q.notify({
      type: 'positive',
      message: `${removed} cards revoked`,
      caption: 'Locks are removing them now',
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: `Deleted ${removed} of ${cards.length} cards`,
      caption: `${e instanceof Error ? e.message : String(e)}. Remaining cards keep their tags; retry to finish.`,
    });
  } finally {
    deleting.value = false;
  }
}

function startCreate() {
  editing.value = null;
  dialogOpen.value = true;
}
function startEdit(c: AccessCard) {
  editing.value = c;
  dialogOpen.value = true;
}

// ── Display helpers ────────────────────────────────────────────────
const fmt = (s: string) =>
  new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

type Windowed = Pick<AccessCard, 'start' | 'end'> & { accessHoursId?: string | null };

/** The named schedule a card follows, when it does (and the doc is loaded). */
function scheduleOf(c: Windowed) {
  return c.accessHoursId ? data.accessHours.find((h) => h.id === c.accessHoursId) : undefined;
}

function windowLabel(c: Windowed): string {
  const h = scheduleOf(c);
  if (h) return `${h.name} · ${describeAccessHours(h)}`;
  if (c.start && c.end) return `${fmt(c.start)} – ${fmt(c.end)}`;
  if (c.start) return `From ${fmt(c.start)}`;
  if (c.end) return `Until ${fmt(c.end)}`;
  return 'Permanent';
}

type CardStatus = 'Active' | 'Upcoming' | 'Expired';
function statusOf(c: Windowed): CardStatus {
  const w = scheduleOf(c) ?? c;
  const now = Date.now();
  if (w.start && new Date(w.start).getTime() > now) return 'Upcoming';
  if (w.end && new Date(w.end).getTime() <= now) return 'Expired';
  return 'Active';
}

function pillStyle(c: Windowed): { color: string; background: string } {
  const s = statusOf(c);
  if (s === 'Active') return { color: 'var(--kp-green)', background: 'var(--kp-green-soft)' };
  if (s === 'Upcoming') return { color: 'var(--kp-amber)', background: 'var(--kp-amber-soft)' };
  return { color: 'var(--kp-muted)', background: 'var(--kp-line-3)' };
}

// `lockIds` is typed as required but comes from a blind-cast Firestore doc, and this
// is a render path — a doc missing it would throw and blank the page rather than
// just dropping a row. Read it through here everywhere.
function lockIdsOf(c: AccessCard): string[] {
  return Array.isArray(c.lockIds) ? c.lockIds : [];
}

function lockNames(c: AccessCard): string {
  const names = lockIdsOf(c).map((id) => data.lockById(id)?.name ?? id);
  return names.slice(0, 3).join(', ') + (names.length > 3 ? `, +${names.length - 3} more` : '');
}

// ── Delete ─────────────────────────────────────────────────────────
function confirmDelete(c: AccessCard) {
  $q.dialog({
    title: 'Revoke card',
    message: `Delete “${c.name}”? Card ${uidToHex(c.uid)} will be removed from ${lockIdsOf(c).length} lock${
      lockIdsOf(c).length === 1 ? '' : 's'
    } on the gateways' next pass.`,
    cancel: true,
    ok: { label: 'Revoke & delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void remove(c);
  });
}
async function remove(c: AccessCard) {
  try {
    await deleteAccessCard(c);
    $q.notify({ type: 'positive', message: 'Card revoked', caption: 'Locks are removing it now' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete card',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}

function confirmDeleteFp(f: Fingerprint) {
  const lockName = data.lockById(f.lockId)?.name ?? f.lockId;
  $q.dialog({
    title: 'Revoke fingerprint',
    message: `Delete “${f.name}”? It will be removed from ${lockName} on the next phone sync at that lock.`,
    cancel: true,
    ok: { label: 'Revoke & delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void removeFp(f);
  });
}
async function removeFp(f: Fingerprint) {
  try {
    await deleteFingerprint(f);
    $q.notify({
      type: 'positive',
      message: 'Fingerprint revoked',
      caption: 'It comes off the lock on the next phone sync there',
    });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete fingerprint',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}
</script>

<style scoped lang="scss">
.kp-tag-label {
  display: block;
  margin-bottom: 6px;
  color: var(--kp-ink-2);
}
.kp-tag-filter {
  width: 100%;
  min-height: 44px;
  padding: 8px 12px;
  border: 0;
  border-radius: 10px;
  background: var(--kp-field, #f4f1ea);
  color: var(--kp-ink);
  font: inherit;
  font-size: 16px;
  &:focus-visible {
    outline: 2px solid var(--kp-accent);
  }
}
.kp-cardrow__tag {
  color: var(--kp-ink-2);
  overflow-wrap: anywhere;
}
.kp-cards-empty {
  padding: 22px 18px;
  font-size: 12.5px;
  color: var(--kp-faint);
  text-align: center;
}
.kp-cardrow {
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-cardrow__name {
  font-size: 13px;
  font-weight: 500;
}
.kp-cardrow__sub {
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-top: 2px;
}
.kp-cardrow__locks {
  color: var(--kp-faint);
}
.kp-cardrow__uid {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.5px;
  flex: none;
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
@media (max-width: 640px) {
  .kp-cardrow {
    flex-wrap: wrap;
  }
}
</style>
