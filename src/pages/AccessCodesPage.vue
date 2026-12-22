<template>
  <div style="max-width: 860px">
    <div class="kp-card overflow-hidden q-mb-md">
      <div class="kp-section-head">
        <div>Access codes</div>
        <q-btn
          unelevated
          no-caps
          dense
          class="kp-btn-soft"
          label="+ New codes"
          @click="startCreate"
        />
      </div>

      <div v-if="!data.accessCodes.length" class="kp-codes-empty">
        No standalone codes yet. Create one — or a whole run of monthly codes — and apply it to any
        group of locks, independent of bookings.
      </div>

      <div v-for="c in data.accessCodes" :key="c.id" class="kp-coderow row items-center no-wrap">
        <div class="col" style="min-width: 0">
          <div class="row items-center no-wrap" style="gap: 8px">
            <span class="kp-coderow__name ellipsis">{{ c.name }}</span>
            <span class="kp-pill" :style="pillStyle(c)">
              <span class="kp-dot" :style="{ background: pillStyle(c).color }" />
              {{ statusOf(c) }}
            </span>
            <ProvisioningSummary
              :cred-id="accessCodeCredId(c.id, c.rev)"
              :lock-ids="c.lockIds"
              :name="c.name"
            />
          </div>
          <div class="kp-coderow__sub ellipsis">
            {{ windowLabel(c) }} · {{ c.lockIds.length }} lock{{ c.lockIds.length === 1 ? '' : 's' }}
            <span class="kp-coderow__locks">— {{ lockNames(c) }}</span>
          </div>
        </div>

        <div class="kp-mono kp-coderow__code">{{ c.code }}</div>

        <q-btn flat dense round icon="edit" size="sm" title="Edit" @click="startEdit(c)" />
        <q-btn
          flat
          dense
          round
          icon="delete_outline"
          size="sm"
          color="negative"
          title="Revoke & delete"
          @click="confirmDelete(c)"
        />
      </div>
    </div>

    <div class="kp-card q-pa-lg">
      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">How these work</div>
      <div style="font-size: 12px; color: var(--kp-muted); line-height: 1.6">
        Access codes are pins provisioned directly onto a group of locks, in parallel to the
        booking-driven credentials. Each code is pushed to its locks by the gateways on their next
        pass; the validity window is enforced on the lock itself, so an expired code stops working
        even offline. Deleting a code queues its removal from every lock it was applied to.
      </div>
    </div>

    <AccessCodeDialog v-model="dialogOpen" :editing="editing" />
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useQuasar } from 'quasar';
import { useDataStore } from '@/stores/data';
import { deleteAccessCode } from '@/services/access-codes';
import { describeAccessHours } from '@/services/access-hours';
import { accessCodeCredId } from '@/services/provisioning';
import AccessCodeDialog from '@/components/AccessCodeDialog.vue';
import ProvisioningSummary from '@/components/ProvisioningSummary.vue';
import type { AccessCode } from '@/data/access-control';

const $q = useQuasar();
const data = useDataStore();

const dialogOpen = ref(false);
const editing = ref<AccessCode | null>(null);

function startCreate() {
  editing.value = null;
  dialogOpen.value = true;
}
function startEdit(c: AccessCode) {
  editing.value = c;
  dialogOpen.value = true;
}

// ── Display helpers ────────────────────────────────────────────────
const fmt = (s: string) =>
  new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** The named schedule a code follows, when it does (and the doc is loaded). */
function scheduleOf(c: AccessCode) {
  return c.accessHoursId ? data.accessHours.find((h) => h.id === c.accessHoursId) : undefined;
}

function windowLabel(c: AccessCode): string {
  const h = scheduleOf(c);
  if (h) return `${h.name} · ${describeAccessHours(h)}`;
  if (c.start && c.end) return `${fmt(c.start)} – ${fmt(c.end)}`;
  if (c.start) return `From ${fmt(c.start)}`;
  if (c.end) return `Until ${fmt(c.end)}`;
  return 'Permanent';
}

type CodeStatus = 'Active' | 'Upcoming' | 'Expired';
function statusOf(c: AccessCode): CodeStatus {
  const w = scheduleOf(c) ?? c;
  const now = Date.now();
  if (w.start && new Date(w.start).getTime() > now) return 'Upcoming';
  if (w.end && new Date(w.end).getTime() <= now) return 'Expired';
  return 'Active';
}

function pillStyle(c: AccessCode): { color: string; background: string } {
  const s = statusOf(c);
  if (s === 'Active') return { color: 'var(--kp-green)', background: 'var(--kp-green-soft)' };
  if (s === 'Upcoming') return { color: 'var(--kp-amber)', background: 'var(--kp-amber-soft)' };
  return { color: 'var(--kp-muted)', background: 'var(--kp-line-3)' };
}

function lockNames(c: AccessCode): string {
  const names = c.lockIds.map((id) => data.lockById(id)?.name ?? id);
  return names.slice(0, 3).join(', ') + (names.length > 3 ? `, +${names.length - 3} more` : '');
}

// ── Delete ─────────────────────────────────────────────────────────
function confirmDelete(c: AccessCode) {
  $q.dialog({
    title: 'Revoke access code',
    message: `Delete “${c.name}”? The code ${c.code} will be removed from ${c.lockIds.length} lock${
      c.lockIds.length === 1 ? '' : 's'
    } on the gateways' next pass.`,
    cancel: true,
    ok: { label: 'Revoke & delete', color: 'negative', unelevated: true, noCaps: true },
  }).onOk(() => {
    void remove(c);
  });
}
async function remove(c: AccessCode) {
  try {
    await deleteAccessCode(c);
    $q.notify({ type: 'positive', message: 'Code revoked', caption: 'Locks are removing it now' });
  } catch (e) {
    $q.notify({
      type: 'negative',
      message: 'Could not delete code',
      caption: e instanceof Error ? e.message : String(e),
    });
  }
}
</script>

<style scoped lang="scss">
.kp-codes-empty {
  padding: 22px 18px;
  font-size: 12.5px;
  color: var(--kp-faint);
  text-align: center;
}
.kp-coderow {
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-coderow__name {
  font-size: 13px;
  font-weight: 500;
}
.kp-coderow__sub {
  font-size: 11.5px;
  color: var(--kp-muted);
  margin-top: 2px;
}
.kp-coderow__locks {
  color: var(--kp-faint);
}
.kp-coderow__code {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 1px;
  flex: none;
}
.kp-btn-soft {
  border: 1px solid var(--kp-accent-border);
  background: var(--kp-accent-soft);
  color: var(--kp-accent-deep);
  font-size: 11.5px;
}
@media (max-width: 640px) {
  .kp-coderow {
    flex-wrap: wrap;
  }
}
</style>
