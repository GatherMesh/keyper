import { collection, doc, deleteDoc, setDoc, updateDoc } from 'firebase/firestore';
import { orgRef } from './firebase';
import { spareCards, type User } from '@/data/access-control';
import {
  generateCode,
  provisionUser,
  provisionUserCard,
  provisionUserPin,
  revokeUser,
  revokeUserCard,
} from './provisioning';

export interface NewUserInput {
  name: string;
  email: string;
  bookingId: string;
  bookingName: string;
  /** Zone ids the user is granted (drives which locks receive credentials). */
  zoneIds: string[];
  /** Access window label (e.g. the booking's dates); shown on the user. */
  window: string;
  creds: { pin: boolean; card: boolean; app: boolean };
}

/**
 * Create a guest user on a booking and provision their credentials across the
 * selected zones' locks. Returns the new user. The credential write to
 * `locks/*.desired` is what creates the lock ops (see services/provisioning.ts).
 */
export async function createUser(input: NewUserInput): Promise<User> {
  const ref = doc(collection(orgRef(), 'users'));
  const card = input.creds.card
    ? (spareCards[Math.floor(Math.random() * spareCards.length)] ?? '—')
    : '—';
  const user: User = {
    id: ref.id,
    name: input.name.trim(),
    email: input.email.trim(),
    role: 'Guest',
    booking: input.bookingName,
    bId: input.bookingId,
    code: input.creds.pin ? generateCode() : '',
    card,
    cardOk: card !== '—',
    app: input.creds.app ? 'Pending' : 'Not invited',
    appDevice: input.creds.app ? 'Not paired' : '—',
    window: input.window,
    type: 'guest',
    zoneIds: input.zoneIds,
  };
  await setDoc(ref, user);
  await provisionUser(user.id, input.zoneIds);
  return user;
}

/**
 * Delete a user: first revoke their credentials from every lock (so the
 * reconciler removes them), then remove the user document.
 */
export async function deleteUser(userId: string): Promise<void> {
  await revokeUser(userId);
  await deleteDoc(doc(orgRef(), 'users', userId));
}

/** Cut all of a user's lock access, leaving the user record in place. */
export async function revokeUserAccess(userId: string): Promise<void> {
  await revokeUser(userId);
}

/** Reset a user's passcode to a fresh value and push it to their locks. */
export async function resetUserCode(userId: string): Promise<string> {
  const code = generateCode();
  await updateDoc(doc(orgRef(), 'users', userId), { code });
  await provisionUserPin(userId);
  return code;
}

/** Set a user's RFID card number (a plain integer) and provision it. */
export async function setUserCard(userId: string, card: number): Promise<void> {
  await updateDoc(doc(orgRef(), 'users', userId), { card, cardOk: true });
  await provisionUserCard(userId);
}

/** Clear all of a user's cards and revoke the card credential from their locks. */
export async function clearUserCards(userId: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'users', userId), { card: '—', cardOk: false });
  await revokeUserCard(userId);
}
