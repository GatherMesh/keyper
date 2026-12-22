import { defineStore } from 'pinia';

/**
 * App-level UI state. `org` / `showCapacityWarnings` mirror the design's
 * "tweaks" and would eventually be driven by the venue config.
 */
interface UiState {
  org: string;
  showCapacityWarnings: boolean;
  // Mobile nav drawer open/closed. Ignored above the drawer breakpoint, where
  // the sidebar is always docked (see MainLayout's `show-if-above`).
  drawerOpen: boolean;
}

export const useUiStore = defineStore('ui', {
  state: (): UiState => ({
    org: '',
    showCapacityWarnings: true,
    drawerOpen: false,
  }),
  actions: {
    toggleDrawer() {
      this.drawerOpen = !this.drawerOpen;
    },
  },
});
