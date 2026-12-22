import { request } from './http';
export function getFunctions() { return {}; }
export function connectFunctionsEmulator() { /* same-origin Rust API */ }
export function httpsCallable<Input = unknown, Output = unknown>(_functions: unknown, name: string) {
  return async (data?: Input): Promise<{ data: Output }> => ({ data: await request<Output>(`call/${name}`, data ?? {}) });
}
