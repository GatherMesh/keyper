// @ts-nocheck — vendored from the upstream ttlock-core module. This portable
// TTLock protocol core is type-checked in its source repo; keyper's stricter tsconfig
// (noUncheckedIndexedAccess, exactOptionalPropertyTypes) flags only style issues here.
// Suppressed to keep this a faithful copy that can be re-synced from upstream.

// Portable TTLock protocol core. Zero Quasar/Capacitor/DOM dependencies — safe to port to C/ESP32.
export * from './types';
export * from './transport';
export * from './lock';
export { DEFAULT_V3 } from './protocol/envelope';
export type { LockVersion, ParsedFrame } from './protocol/envelope';
export {
  SERVICE_UUID,
  WRITE_UUID,
  NOTIFY_UUID,
  SERVICE_UUID_SHORT,
  CommandType,
  KeyboardPwdType,
  PwdOperateType,
  ICOperate,
} from './protocol/constants';
export { buildFrame, parseFrame, FrameParser } from './protocol/envelope';
export { toHex, fromHex } from './protocol/bytes';
