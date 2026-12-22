import { collection, doc, setDoc, updateDoc, deleteDoc, Timestamp } from 'firebase/firestore';
import { orgRef } from './firebase';
import type { WifiNetwork, WifiBssidMode } from '@/data/access-control';

/**
 * Canonicalise a MAC to the stored form `AA:BB:CC:DD:EE:FF` (uppercase,
 * colon-separated). Mirrors `normalizeMac` in the Cloud Functions, so a BSSID
 * stored here matches the form the `/wifi` endpoint serves and the gateway
 * compares scanned BSSIDs against. Returns null if no hex is present.
 */
export function normalizeMac(raw: string): string | null {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length < 2) return null;
  return hex.match(/.{1,2}/g)!.join(':');
}

/** Add a WiFi network gateways may join. New networks join any AP by default. */
export async function createWifiNetwork(ssid: string, password: string): Promise<WifiNetwork> {
  const ref = doc(collection(orgRef(), 'wifiNetworks'));
  const network: WifiNetwork = {
    id: ref.id,
    ssid: ssid.trim(),
    password,
    bssidMode: 'all',
    bssids: [],
    createdAt: Timestamp.now(),
  };
  await setDoc(ref, network);
  return network;
}

/** Remove a WiFi network. */
export async function deleteWifiNetwork(id: string): Promise<void> {
  await deleteDoc(doc(orgRef(), 'wifiNetworks', id));
}

/** Set how a network filters access points by BSSID (all / allow / block). */
export async function setWifiNetworkMode(id: string, mode: WifiBssidMode): Promise<void> {
  await updateDoc(doc(orgRef(), 'wifiNetworks', id), { bssidMode: mode });
}

/**
 * Add a BSSID to a network's allow/block list. The MAC is normalised before
 * storing; duplicates are rejected. The whole list is rewritten so the entry's
 * optional label is preserved (arrayUnion can't dedupe by mac alone).
 */
export async function addWifiBssid(
  network: WifiNetwork,
  mac: string,
  label: string,
): Promise<void> {
  const normalized = normalizeMac(mac);
  if (!normalized) throw new Error('Enter a valid MAC address');
  const existing = network.bssids ?? [];
  if (existing.some((b) => b.mac === normalized)) {
    throw new Error('That BSSID is already listed for this network');
  }
  const trimmed = label.trim();
  const bssids = [...existing, trimmed ? { mac: normalized, label: trimmed } : { mac: normalized }];
  await updateDoc(doc(orgRef(), 'wifiNetworks', network.id), { bssids });
}

/** Remove a BSSID from a network's allow/block list. */
export async function removeWifiBssid(network: WifiNetwork, mac: string): Promise<void> {
  const bssids = (network.bssids ?? []).filter((b) => b.mac !== mac);
  await updateDoc(doc(orgRef(), 'wifiNetworks', network.id), { bssids });
}
