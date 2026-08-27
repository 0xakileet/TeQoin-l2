/**
 * Activation value zero is the staging sentinel for rules enabled from
 * genesis. Genesis itself is block zero, so block one is the first block that
 * carries post-rule transactions and an authenticated Engine envelope.
 */
export function firstRuleL2Block(activationL2Block: bigint): bigint {
  if (activationL2Block < 0n) throw new Error('L2 activation block cannot be negative');
  return activationL2Block === 0n ? 1n : activationL2Block;
}

export function activationParentL2Block(activationL2Block: bigint): bigint {
  return firstRuleL2Block(activationL2Block) - 1n;
}

export function isGenesisActive(activationL2Block: bigint): boolean {
  return activationL2Block === 0n;
}
