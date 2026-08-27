import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStorage, getRetentionCutoff, shouldRunRetention } from './retention-policy';

test('retention cutoff keeps the configured inclusive block window', () => {
  assert.equal(getRetentionCutoff(200000n, 100000), 100001n);
  assert.equal(getRetentionCutoff(99n, 100), 0n);
  assert.equal(getRetentionCutoff(100n, 0), null);
});

test('retention scheduling is deterministic at the configured interval', () => {
  assert.equal(shouldRunRetention(100n, null, 50), true);
  assert.equal(shouldRunRetention(149n, 100n, 50), false);
  assert.equal(shouldRunRetention(150n, 100n, 50), true);
});

test('storage guard rejects percentage and free-byte threshold breaches', () => {
  assert.equal(
    evaluateStorage(
      { totalBytes: 1000, availableBytes: 199 },
      { maxUsedPercent: 80, minFreeBytes: 0 }
    ).healthy,
    false
  );

  assert.equal(
    evaluateStorage(
      { totalBytes: 1000, availableBytes: 300 },
      { maxUsedPercent: 80, minFreeBytes: 400 }
    ).healthy,
    false
  );

  assert.equal(
    evaluateStorage(
      { totalBytes: 1000, availableBytes: 300 },
      { maxUsedPercent: 80, minFreeBytes: 200 }
    ).healthy,
    true
  );
});
