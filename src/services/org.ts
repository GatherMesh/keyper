import { doc, type DocumentReference } from 'firebase/firestore';
import { orgRef } from './firebase';
import type { SyncConfig, GatewayConfig } from '@/data/access-control';

/** The tenant record (orgs/{orgId}). */
export interface OrgDoc {
  name: string;
  ownerUid: string;
  /** Site IANA zone for lock clock sync, access windows and scheduled notifications. */
  timezone?: string;
}

export const orgDocRef = () => orgRef() as DocumentReference<OrgDoc>;

/** Venue360 booking-sync configuration — a single per-org config doc. */
export const syncConfigRef = () => doc(orgRef(), 'config', 'sync') as DocumentReference<SyncConfig>;

/** Per-org gateway loop-timing config — served to gateways via GET /gateway-config. */
export const gatewayConfigRef = () =>
  doc(orgRef(), 'config', 'gateway') as DocumentReference<GatewayConfig>;
