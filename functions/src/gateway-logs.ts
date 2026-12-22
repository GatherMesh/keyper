// Older gateway images can upload decrypted frames, raw pages, literal PINs
// and HTTP error bodies. Drop entire affected lines, even if truncated mid-value.
export function safeGatewayLogLine(line: string): boolean {
  return !(
    /\[(?:tx|rx)\].*data=/i.test(line) ||
    /\[(?:oplog|passage|listpc|listic)\].*\braw\b/i.test(line) ||
    /\[ensure_passcode\].*(?:add of |retrying ")/i.test(line) ||
    /\[api\] POST \/jobs(?:\/report)? -> -?\d+ \S/.test(line)
  );
}
