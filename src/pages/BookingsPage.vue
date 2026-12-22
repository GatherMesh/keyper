<template>
  <div class="column q-gutter-sm">
    <div class="row justify-end q-mb-xs">
      <q-btn
        unelevated
        no-caps
        dense
        color="primary"
        class="kp-newbooking"
        icon="add"
        label="New booking"
        @click="newBookingOpen = true"
      />
    </div>
    <div
      v-for="b in data.bookings"
      :key="b.id"
      class="kp-card kp-bookingrow row items-center"
      @click="open(b.id)"
    >
      <div class="kp-bookingrow__main" style="min-width: 0">
        <div class="text-weight-medium" style="font-size: 14px">{{ b.name }}</div>
        <div style="font-size: 11.5px; color: var(--kp-faint); margin-top: 2px">
          {{ b.org }} · Host {{ b.host }}
        </div>
      </div>
      <div class="kp-bookingrow__zones row q-gutter-xs">
        <span v-for="z in b.zones" :key="z" class="kp-zonetag">{{ z }}</span>
      </div>
      <div class="kp-mono kp-bookingrow__dates">{{ b.dates }}</div>
      <div class="kp-bookingrow__users">
        <div class="kp-mono text-weight-medium" style="font-size: 13px">{{ b.users }}</div>
        <div style="font-size: 9px; color: var(--kp-faint)">users</div>
      </div>
      <span
        class="kp-bstatus"
        :style="{ background: bs(b.status).bg, color: bs(b.status).color }"
        >{{ bs(b.status).label }}</span
      >
      <q-btn
        flat
        round
        dense
        size="sm"
        icon="event"
        class="kp-bookingrow__edit"
        @click.stop="editWindow(b.id)"
      >
        <q-tooltip>Edit access window</q-tooltip>
      </q-btn>
    </div>

    <EditAccessWindowDialog v-if="editId" v-model="editOpen" :booking-id="editId" />
    <NewBookingDialog v-model="newBookingOpen" />
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useDataStore } from '@/stores/data';
import { bookingStatus } from '@/utils/format';
import EditAccessWindowDialog from '@/components/EditAccessWindowDialog.vue';
import NewBookingDialog from '@/components/NewBookingDialog.vue';

const router = useRouter();
const data = useDataStore();
const bs = bookingStatus;
const open = (id: string) => router.push({ name: 'booking', params: { id } });

const editId = ref<string | null>(null);
const editOpen = ref(false);
function editWindow(id: string) {
  editId.value = id;
  editOpen.value = true;
}

const newBookingOpen = ref(false);
</script>

<style scoped lang="scss">
.kp-bookingrow {
  gap: 18px;
  padding: 16px 18px;
  cursor: pointer;
  flex-wrap: nowrap;
  &:hover {
    border-color: var(--kp-accent-border);
    background: #fcfbf8;
  }
}
.kp-bookingrow__main {
  flex: 1.5;
}
.kp-bookingrow__zones {
  flex: 1.4;
  font-size: 11px;
  flex-wrap: wrap;
}
.kp-zonetag {
  background: var(--kp-tan-soft);
  padding: 2px 9px;
  border-radius: 20px;
  color: var(--kp-ink-2);
}
.kp-bookingrow__dates {
  font-size: 11.5px;
  color: var(--kp-ink-2);
  width: 160px;
}
.kp-bookingrow__users {
  width: 60px;
  text-align: center;
}
.kp-bstatus {
  width: 90px;
  text-align: center;
  font-size: 11px;
  padding: 5px 0;
  border-radius: 7px;
}
.kp-bookingrow__edit {
  color: var(--kp-faint);
  &:hover {
    color: var(--kp-accent-deep);
  }
}
@media (max-width: 640px) {
  .kp-bookingrow {
    flex-wrap: wrap;
    gap: 10px 14px;
  }
  .kp-bookingrow__main {
    flex: 1 0 100%;
  }
  .kp-bookingrow__dates {
    width: auto;
  }
}
</style>
