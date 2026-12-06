import assert from 'node:assert/strict';
import test from 'node:test';
import { base64ToBytes, bytesToBase64 } from '../src/binaryTransfer.ts';

test('bytesToBase64 and base64ToBytes round-trip empty, binary, and multi-chunk buffers', () => {
  assert.equal(bytesToBase64(new Uint8Array(0)), '');
  assert.deepEqual(base64ToBytes(''), new Uint8Array(0));

  const large = new Uint8Array(100_000);
  for (let i = 0; i < large.length; i++) {
    large[i] = (i * 73 + 17) & 0xff;
  }
  const encoded = bytesToBase64(large);
  const decoded = base64ToBytes(encoded);
  assert.deepEqual(decoded, large);
});
