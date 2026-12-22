import assert from 'node:assert/strict';
import { safeGatewayLogLine } from './lib/gateway-logs.js';

for (const line of [
  '12:10:00 [tx] cmd=0x03 data=1234',
  '+12s [rx] echo=0x19 status=0x01 data=abcdef crc=1',
  '[oplog] seq 5 raw 0123',
  '[listpc] seq 1 raw 0123',
  '[passage] raw abcd',
  '[ensure_passcode] add of "0000" rejected',
  '[ensure_passcode] period-2099 form rejected - retrying "123',
  '[api] POST /jobs/report -> 400 {"error":"sensitive"}',
]) assert.equal(safeGatewayLogLine(line), false, line);

for (const line of [
  '[tx] cmd=0x03',
  '[rx] echo=0x19 status=0x01 crc=1',
  '[api] POST /jobs -> 401',
  '[ensure_passcode] add rejected (status 0)',
  '[ble] connect refused (rc=7)',
]) assert.equal(safeGatewayLogLine(line), true, line);
