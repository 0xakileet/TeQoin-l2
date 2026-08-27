import { Log, Transaction } from '../types';

const ERC20_TRANSFER_TOPIC0 =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface BlockActivity {
  transactionCount: number;
  nativeSendTransactionCount: number;
  erc20TransactionCount: number;
}

export function calculateBlockActivity(
  transactions: Transaction[],
  logs: Log[]
): BlockActivity {
  const erc20Transactions = new Set(
    logs
      .filter((log) => log.topic0?.toLowerCase() === ERC20_TRANSFER_TOPIC0)
      .map((log) => log.transactionHash.toLowerCase())
  );

  return {
    transactionCount: transactions.length,
    // A transaction that moves native value and emits an ERC-20 transfer is
    // intentionally represented in both counters; these are activity metrics,
    // not mutually exclusive transaction categories.
    nativeSendTransactionCount: transactions.filter((tx) => BigInt(tx.value) !== 0n).length,
    erc20TransactionCount: erc20Transactions.size,
  };
}
