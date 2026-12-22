import { arrayUnion, collection, doc, setDoc, updateDoc } from 'firebase/firestore';
import { orgRef } from './firebase';
import { formatDateRange } from '@/utils/format';
import { reprovisionBooking } from './provisioning';
import type { Booking, BookingStatus } from '@/data/access-control';

/**
 * Update a booking's access window. `start`/`end` are `datetime-local` strings
 * (YYYY-MM-DDTHH:mm); the human-readable `dates` label is kept in sync so the
 * list/detail views render the new range without extra work. The booking's
 * users are re-provisioned so their credentials carry the new validity window.
 */
export async function updateBookingAccessWindow(
  bookingId: string,
  start: string,
  end: string,
): Promise<void> {
  await updateDoc(doc(orgRef(), 'bookings', bookingId), {
    start,
    end,
    dates: formatDateRange(start, end),
  });
  await reprovisionBooking(bookingId);
}

/**
 * Add a zone to a booking. Its users gain access to the zone's locks, so they
 * are re-provisioned (credentials written onto the newly-reachable locks).
 */
export async function addZoneToBooking(bookingId: string, zoneName: string): Promise<void> {
  await updateDoc(doc(orgRef(), 'bookings', bookingId), { zones: arrayUnion(zoneName) });
  await reprovisionBooking(bookingId);
}

export interface NewBookingInput {
  name: string;
  org: string;
  host: string;
  start?: string;
  end?: string;
  zones: string[];
  status?: BookingStatus;
}

/**
 * Create a booking. A fresh booking has no users yet, so no lock credentials
 * are written here — provisioning happens as users are added to it (see
 * services/users.ts). Returns the new booking.
 */
export async function createBooking(input: NewBookingInput): Promise<Booking> {
  const ref = doc(collection(orgRef(), 'bookings'));
  const booking: Booking = {
    id: ref.id,
    name: input.name.trim(),
    org: input.org.trim() || 'Private',
    host: input.host.trim(),
    dates: input.start && input.end ? formatDateRange(input.start, input.end) : 'Dates TBC',
    ...(input.start ? { start: input.start } : {}),
    ...(input.end ? { end: input.end } : {}),
    zones: input.zones,
    users: 0,
    status: input.status ?? 'upcoming',
  };
  await setDoc(ref, booking);
  return booking;
}
