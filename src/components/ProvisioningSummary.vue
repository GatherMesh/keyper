<template>
  <!-- Per-lock rollout of one code/card credential: count chips summarising how
       many of its locks actually hold it vs are still syncing vs failed, and a
       dialog listing each lock's state. Reads the same desired / actual / ops
       trio the lock detail page uses, keyed by the credential's current credId. -->
  <span
    v-if="rows.length"
    class="kp-provsum row inline items-center no-wrap"
    role="button"
    :title="`Lock-by-lock status for ${name}`"
    @click.stop="open = true"
  >
    <span v-for="chip in chips" :key="chip.key" class="kp-pill" :style="chip.style">
      <span class="kp-dot" :style="{ background: chip.style.color }" />
      {{ chip.label }}
    </span>
  </span>

  <q-dialog v-model="open" transition-show="jump-up" transition-hide="jump-down">
    <div class="kp-modal">
      <div class="kp-modal__head row items-center no-wrap">
        <div class="col">
          <div class="kp-modal__title">{{ name }}</div>
          <div class="kp-modal__sub">
            {{ summaryLine }}
          </div>
        </div>
        <div class="kp-modal__close" @click="open = false">×</div>
      </div>

      <div class="q-pa-md">
        <div
          v-for="r in rows"
          :key="r.lockId"
          class="kp-provrow kp-provrow--link row items-center no-wrap"
          role="button"
          :title="`Open ${r.lockName}`"
          @click="goToLock(r.lockId)"
        >
          <div class="col" style="min-width: 0">
            <div class="kp-provrow__name ellipsis">{{ r.lockName }}</div>
            <div
              v-if="r.detail"
              class="kp-provrow__detail ellipsis"
              :class="{ 'kp-provrow__detail--error': r.bucket === 'failed' }"
              :title="r.detail"
            >
              {{ r.detail }}
            </div>
          </div>
          <span v-if="r.zone" class="kp-provrow__zone">{{ r.zone }}</span>
          <span class="kp-pill" :style="BUCKET_STYLE[r.bucket]">
            <span class="kp-dot" :style="{ background: BUCKET_STYLE[r.bucket].color }" />
            {{ r.label }}
          </span>
        </div>
      </div>
    </div>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';

const router = useRouter();

// Jump to a lock's detail page from the per-lock rollout list; close the dialog
// first so returning to this page doesn't leave it hanging open.
function goToLock(lockId: string) {
  open.value = false;
  void router.push({ name: 'lock', params: { id: lockId } });
}

const props = defineProps<{
  /** The credential's on-lock id at its current rev (accessCodeCredId / accessCardCredId). */
  credId: string;
  /** The locks the code/card is applied to (its doc's lockIds). */
  lockIds: string[];
  /** Display label for the dialog title, e.g. the code's name. */
  name: string;
}>();

const data = useDataStore();
const open = ref(false);

// ── Per-lock state, bucketed the same way LockDetailPage's sync badge is ──
type Bucket = 'added' | 'pending' | 'failed' | 'removed';

interface Row {
  lockId: string;
  lockName: string;
  zone: string;
  bucket: Bucket;
  label: string;
  detail: string | null;
}

const BUCKET_ORDER: Record<Bucket, number> = { failed: 0, pending: 1, added: 2, removed: 3 };

const BUCKET_STYLE: Record<Bucket, { color: string; background: string }> = {
  added: { color: 'var(--kp-green)', background: 'var(--kp-green-soft)' },
  pending: { color: 'var(--kp-amber)', background: 'var(--kp-amber-soft)' },
  failed: { color: 'var(--kp-red)', background: 'var(--kp-red-soft)' },
  removed: { color: 'var(--kp-muted)', background: 'var(--kp-line-3)' },
};

const rows = computed<Row[]>(() => {
  // Defensive: `lockIds` is typed as required, but it reaches us from a Firestore
  // doc the store blind-casts, and this is a render path — throwing here blanks the
  // whole page instead of dropping one row.
  const lockIds = Array.isArray(props.lockIds) ? props.lockIds : [];
  const out = lockIds.map((lockId): Row => {
    const lock = data.lockById(lockId);
    const state = data.lockStateById(lockId);
    const dc = lock?.desired?.credentials?.[props.credId];
    const ac = state?.actual?.credentials?.[props.credId];
    const op = (state?.ops ?? []).find(
      (o) => o.credId === props.credId && (o.state === 'pending' || o.state === 'parked'),
    );
    const base = { lockId, lockName: lock?.name ?? lockId, zone: lock?.zone ?? '' };

    // A static lock (coded padlock) never receives intent — the code is set on it
    // by hand, so there is nothing to wait for.
    if (lock?.static) {
      return { ...base, bucket: 'added', label: 'Static', detail: 'Set by hand — nothing to push' };
    }
    if (op?.state === 'parked') {
      return {
        ...base,
        bucket: 'failed',
        label: op.cancelled ? 'Cancelled' : 'Failed',
        detail: op.lastError,
      };
    }
    if (op) {
      const removing = op.action.startsWith('remove');
      return {
        ...base,
        bucket: 'pending',
        label: removing ? 'Removing' : 'Adding',
        detail: op.attempts > 0 ? `${op.attempts} attempt${op.attempts > 1 ? 's' : ''}` : null,
      };
    }
    if (ac?.status === 'active') {
      // Present:false with the credential still on the lock = the reconciler
      // hasn't materialised the remove yet; anything else is genuinely on.
      if (dc && !dc.present) {
        return { ...base, bucket: 'pending', label: 'Removing', detail: null };
      }
      return { ...base, bucket: 'added', label: 'On lock', detail: null };
    }
    if (dc?.present) {
      // Intent written, no op materialised yet (reconciler hasn't run, or the
      // gateway hasn't picked the job up).
      return { ...base, bucket: 'pending', label: 'Queued', detail: null };
    }
    if (dc) {
      return { ...base, bucket: 'removed', label: 'Removed', detail: null };
    }
    // No intent on the lock at all: grants are withheld from unadopted locks,
    // and a just-created code's writes may not have streamed in yet.
    if (lock?.adopted === false) {
      return { ...base, bucket: 'pending', label: 'Not adopted', detail: 'Adopt the lock first' };
    }
    return { ...base, bucket: 'pending', label: 'Queued', detail: null };
  });
  return out.sort(
    (a, b) => BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket] || a.lockName.localeCompare(b.lockName),
  );
});

const counts = computed(() => {
  const c: Record<Bucket, number> = { added: 0, pending: 0, failed: 0, removed: 0 };
  for (const r of rows.value) c[r.bucket]++;
  return c;
});

const chips = computed(() => {
  const c = counts.value;
  const total = rows.value.length;
  const out: Array<{ key: Bucket; label: string; style: { color: string; background: string } }> =
    [];
  if (c.added) out.push({ key: 'added', label: `${c.added}/${total} on locks`, style: BUCKET_STYLE.added });
  if (c.pending) out.push({ key: 'pending', label: `${c.pending} pending`, style: BUCKET_STYLE.pending });
  if (c.failed) out.push({ key: 'failed', label: `${c.failed} failed`, style: BUCKET_STYLE.failed });
  if (c.removed && !out.length)
    out.push({ key: 'removed', label: `${c.removed} removed`, style: BUCKET_STYLE.removed });
  return out;
});

const summaryLine = computed(() => {
  const c = counts.value;
  const parts: string[] = [];
  if (c.added) parts.push(`${c.added} on lock${c.added === 1 ? '' : 's'}`);
  if (c.pending) parts.push(`${c.pending} pending`);
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.removed) parts.push(`${c.removed} removed`);
  return parts.join(' · ') || 'No locks';
});
</script>

<style scoped lang="scss">
.kp-provsum {
  gap: 6px;
  cursor: pointer;
  flex: none;
  .kp-pill:hover {
    filter: brightness(0.96);
  }
}
.kp-modal {
  width: 480px;
  max-width: 92vw;
  max-height: 88vh;
  overflow-y: auto;
  background: #fff;
  border-radius: 14px;
}
.kp-modal__head {
  gap: 12px;
  padding: 18px 22px;
  border-bottom: 1px solid var(--kp-line-2);
  position: sticky;
  top: 0;
  background: #fff;
  border-radius: 14px 14px 0 0;
  z-index: 1;
}
.kp-modal__title {
  font-weight: 600;
  font-size: 15px;
}
.kp-modal__sub {
  font-size: 11.5px;
  color: var(--kp-faint);
}
.kp-modal__close {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  background: var(--kp-line-3);
  color: var(--kp-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  font-size: 16px;
  &:hover {
    background: #e9e2d6;
  }
}
.kp-provrow {
  gap: 10px;
  padding: 10px 6px;
  border-bottom: 1px solid var(--kp-line-3);
  &:last-child {
    border-bottom: none;
  }
}
.kp-provrow--link {
  cursor: pointer;
  border-radius: 6px;
  transition: background 0.12s;
  &:hover {
    background: var(--kp-surface-2);
  }
}
.kp-provrow__name {
  font-size: 12.5px;
  font-weight: 500;
}
.kp-provrow__detail {
  font-size: 11px;
  color: var(--kp-muted);
  margin-top: 1px;
}
.kp-provrow__detail--error {
  color: var(--kp-red);
}
.kp-provrow__zone {
  font-size: 10.5px;
  color: #8a7f6b;
  background: var(--kp-tan-soft);
  padding: 2px 8px;
  border-radius: 20px;
  flex: none;
}
</style>
