import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDeliveryReference as compare } from '../src/renderer/components/longTermTasks/deliveryComparison';

test('a reused path alone never establishes unchanged contents', () => {
  const a = { kind: 'file', uri: '/a', sha256: 'a'.repeat(64) };
  assert.equal(compare(a, [{ ...a, uri: '/b' }]), 'removed');
  assert.equal(compare(a, [{ ...a, sha256: 'b'.repeat(64) }]), 'changed');
  assert.equal(compare(a, [{ ...a, sha256: 'A'.repeat(64) }]), 'same');
  assert.equal(compare(a, [a, a]), 'unknown');
  assert.equal(compare(a, [{ ...a, sha256: undefined }]), 'unknown');
  assert.equal(compare(a, [{ ...a, sha256: 'bad' }]), 'unknown');
});
