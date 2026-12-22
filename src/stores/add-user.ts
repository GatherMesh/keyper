import { defineStore } from 'pinia';
import { useDataStore } from '@/stores/data';

type CredKey = 'pin' | 'card' | 'app';

interface AddUserState {
  open: boolean;
  bookingId: string | null;
  selectedZones: string[];
  creds: Record<CredKey, boolean>;
}

export const useAddUserStore = defineStore('addUser', {
  state: (): AddUserState => ({
    open: false,
    bookingId: null,
    selectedZones: [],
    creds: { pin: true, card: true, app: false },
  }),
  getters: {
    booking: (s) => (s.bookingId ? useDataStore().bookingById(s.bookingId) : undefined),
    affectedLocks: (s): number => {
      const data = useDataStore();
      const set = new Set<string>();
      s.selectedZones.forEach((id) => data.zoneById(id)?.lockIds.forEach((l) => set.add(l)));
      return set.size;
    },
  },
  actions: {
    openFor(bookingId: string) {
      const data = useDataStore();
      const b = data.bookingById(bookingId);
      this.bookingId = bookingId;
      this.selectedZones = b
        ? b.zones
            .map((n) => data.zoneByName(n))
            .filter(Boolean)
            .map((z) => z!.id)
        : [];
      this.creds = { pin: true, card: true, app: false };
      this.open = true;
    },
    close() {
      this.open = false;
    },
    toggleZone(id: string) {
      const s = new Set(this.selectedZones);
      if (s.has(id)) s.delete(id);
      else s.add(id);
      this.selectedZones = [...s];
    },
    toggleCred(k: CredKey) {
      this.creds[k] = !this.creds[k];
    },
  },
});
