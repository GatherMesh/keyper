// Self-check for the FR (fingerprint) protocol additions — run with:
//   npx tsx src/ttlock-core/protocol/fr.check.ts
// Asserts the byte layouts derived from the decompiled SDK (CommandUtil_V3.FRManage
// / BluetoothImpl FR dispatch) survive refactors. No framework on purpose.
import { strict as assert } from 'node:assert';
import { frNumberBytes, bytesToIntBE, toHex } from './bytes';
import {
  buildFREnterAddMode,
  buildDeleteFR,
  buildModifyFR,
  buildSearchFR,
  parseFRResponse,
  parseFRList,
  FRAddStatus,
} from './commands';

// frNumberBytes: 6-byte BE round-trip.
assert.equal(toHex(frNumberBytes('1')), '000000000001');
assert.equal(bytesToIntBE(frNumberBytes('123456789012')), 123456789012);

// Builders: op byte + sizes per the decompiled layouts.
assert.deepEqual([...buildFREnterAddMode()], [2]);
const del = buildDeleteFR('258');
assert.equal(del.length, 7);
assert.deepEqual([...del], [3, 0, 0, 0, 0, 1, 2]);
assert.equal(buildModifyFR('258', new Date(), new Date()).length, 17);
assert.deepEqual([...buildSearchFR(0x0102)], [6, 1, 2]);

// parseFRResponse: status at data[4], payload from 5.
// [cmd][resp][?][op][status][...]
assert.deepEqual(parseFRResponse(new Uint8Array([6, 1, 90, 2, 2, 4])), {
  status: FRAddStatus.ENTER_ADD_MODE,
  pressesRequired: 4,
});
assert.deepEqual(parseFRResponse(new Uint8Array([6, 1, 90, 2, 3, 2, 4])), {
  status: FRAddStatus.COLLECTING,
  collected: 2,
});
// A zero collect count means the lock restarted add mode (count at data[6]).
assert.deepEqual(parseFRResponse(new Uint8Array([6, 1, 90, 2, 3, 0, 4])), {
  status: FRAddStatus.ENTER_ADD_MODE,
  pressesRequired: 4,
});
assert.deepEqual(parseFRResponse(new Uint8Array([6, 1, 90, 2, 1, 0, 0, 0, 0, 1, 2])), {
  status: FRAddStatus.ADD_SUCCESS,
  frNumber: '258',
});

// parseFRList: [cmd][resp][battery][op][seq 2 BE][entries of 6+5+5].
const entry = [...frNumberBytes('258'), 26, 1, 1, 0, 0, 99, 11, 30, 23, 59];
const page = new Uint8Array([
  6,
  1,
  90,
  6,
  0,
  1,
  ...entry,
  ...frNumberBytes('999999'),
  ...entry.slice(6),
]);
assert.deepEqual(parseFRList(page), { next: 1, numbers: ['258', '999999'] });
assert.deepEqual(parseFRList(new Uint8Array([6, 1, 90, 6, 0xff, 0xff])), {
  next: 0xffff,
  numbers: [],
});

console.log('fr.check: all assertions passed');
