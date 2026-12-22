// ------------------------------------------------------------------
// Capacitor BLE host for the portable TTLock core.
//
// `src/ttlock-core` is platform-free: it drives a lock purely through the
// `BleTransport` interface (connect / write a frame / receive notification
// chunks). This file is the one Capacitor-specific implementation of that
// interface, bridging the core to `@capacitor-community/bluetooth-le`. It is the
// phone-side analogue of the gateway's NimBLE transport — same protocol, same
// core logic, different radio.
// ------------------------------------------------------------------
import { BleClient, numbersToDataView } from '@capacitor-community/bluetooth-le';
import { SERVICE_UUID, WRITE_UUID, NOTIFY_UUID, type BleTransport } from '@/ttlock-core';
import { ensureBleInitialized } from './ble';

// TTLock characteristic fff2 is write-WITHOUT-response and the lock expects the
// command frame split across ≤20-byte GATT writes (the classic BLE 4.0 payload),
// reassembled lock-side. The core hands us a whole frame; we do the chunking.
const MTU_CHUNK = 20;

export class CapacitorBleTransport implements BleTransport {
  private notifyCb: ((chunk: Uint8Array) => void) | null = null;
  private connected = false;

  /** `deviceId` is the scan-result handle: the MAC on Android, an opaque UUID on iOS. */
  constructor(private readonly deviceId: string) {}

  async connect(attempts = 3): Promise<void> {
    await ensureBleInitialized();
    // TTLock hardware frequently drops the link on the very first connect-and-
    // subscribe after waking, so retry the whole sequence a few times before
    // giving up (the lock is then likely asleep or out of range).
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        await BleClient.connect(this.deviceId, () => {
          // Peripheral dropped the link (timeout, out of range, lock slept).
          this.connected = false;
        });
        this.connected = true;
        // Subscribe to fff4 notifications — the lock streams each response here as
        // one or more chunks; the core's FrameParser reassembles them into frames.
        await BleClient.startNotifications(this.deviceId, SERVICE_UUID, NOTIFY_UUID, (value) => {
          this.notifyCb?.(dataViewToBytes(value));
        });
        return; // connected + subscribed
      } catch (e) {
        lastErr = e;
        this.connected = false;
        try {
          await BleClient.disconnect(this.deviceId);
        } catch {
          /* nothing to tear down */
        }
        if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('failed to connect to lock');
  }

  async disconnect(): Promise<void> {
    if (this.connected) {
      // Best-effort: a flaky link may already be gone, and we still want to release it.
      try {
        await BleClient.stopNotifications(this.deviceId, SERVICE_UUID, NOTIFY_UUID);
      } catch {
        /* notifications may already be torn down */
      }
    }
    try {
      await BleClient.disconnect(this.deviceId);
    } catch {
      /* already disconnected */
    }
    this.connected = false;
  }

  async write(frame: Uint8Array): Promise<void> {
    // TTLock firmware only treats a command as complete once it sees a trailing
    // CRLF (0x0D 0x0A) AFTER the CRC — the core's frame builder/CRC don't include
    // it. Without it the lock silently drops the link instead of responding (the
    // RX FrameParser tolerates the same CRLF). Append it, then chunk to the MTU.
    const out = new Uint8Array(frame.length + 2);
    out.set(frame, 0);
    out[frame.length] = 0x0d;
    out[frame.length + 1] = 0x0a;
    for (let off = 0; off < out.length; off += MTU_CHUNK) {
      const chunk = out.subarray(off, off + MTU_CHUNK);
      await BleClient.writeWithoutResponse(
        this.deviceId,
        SERVICE_UUID,
        WRITE_UUID,
        numbersToDataView(Array.from(chunk)),
      );
    }
  }

  onNotify(cb: (chunk: Uint8Array) => void): void {
    this.notifyCb = cb;
  }
}

/** Copy a notification DataView into a standalone Uint8Array (the view is reused by the plugin). */
function dataViewToBytes(value: DataView): Uint8Array {
  const out = new Uint8Array(value.byteLength);
  for (let i = 0; i < value.byteLength; i++) out[i] = value.getUint8(i);
  return out;
}
