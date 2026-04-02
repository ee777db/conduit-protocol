// ============================================================================
// TRANSACTION LEDGER — Append-only, hash-chained record of all transactions
// Every YIN that moves through the system leaves an indelible mark.
// ============================================================================

import type { Transaction, TransactionType, TransactionFilter } from "../types";

// --- ID Generation ---

function generateTxId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let id = "tx_";
  for (let i = 0; i < 24; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

// --- Hash Chain ---

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function computeTransactionHash(
  id: string,
  type: string,
  from: string,
  to: string,
  amount: number,
  timestamp: number,
  prevHash: string
): Promise<string> {
  const payload = `${id}:${type}:${from}:${to}:${amount}:${timestamp}:${prevHash}`;
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(payload));
  return bufferToHex(hash);
}

// --- Get Previous Hash ---

async function getPreviousHash(db: D1Database): Promise<string> {
  const last = await db
    .prepare("SELECT hash FROM transactions ORDER BY created DESC LIMIT 1")
    .first<{ hash: string }>();

  return last?.hash ?? "GENESIS";
}

// --- Record Transaction ---

export async function recordTransaction(
  db: D1Database,
  type: TransactionType,
  from: string,
  to: string,
  amount: number,
  memo: string,
  balanceAfter: number,
  escrowId?: string
): Promise<Transaction> {
  const id = generateTxId();
  const timestamp = Date.now();
  const prevHash = await getPreviousHash(db);
  const hash = await computeTransactionHash(id, type, from, to, amount, timestamp, prevHash);

  const tx: Transaction = {
    id,
    type,
    from,
    to,
    amount,
    memo,
    timestamp,
    balanceAfter,
    hash,
    prevHash,
  };

  await db
    .prepare(
      `INSERT INTO transactions (id, type, from_agent, to_agent, amount, memo, timestamp, balance_after, hash, prev_hash, escrow_id, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      tx.id,
      tx.type,
      tx.from,
      tx.to,
      tx.amount,
      tx.memo,
      tx.timestamp,
      tx.balanceAfter,
      tx.hash,
      tx.prevHash,
      escrowId ?? null,
      timestamp
    )
    .run();

  return tx;
}

// --- Get Transaction ---

export async function getTransaction(db: D1Database, txId: string): Promise<Transaction | null> {
  const row = await db
    .prepare("SELECT * FROM transactions WHERE id = ?")
    .bind(txId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToTransaction(row);
}

// --- Get Transaction History ---

export async function getTransactionHistory(
  db: D1Database,
  agentId: string,
  filter?: TransactionFilter
): Promise<Transaction[]> {
  let query = "SELECT * FROM transactions WHERE (from_agent = ? OR to_agent = ?)";
  const bindings: unknown[] = [agentId, agentId];

  if (filter?.type) {
    query += " AND type = ?";
    bindings.push(filter.type);
  }
  if (filter?.since) {
    query += " AND timestamp >= ?";
    bindings.push(filter.since);
  }
  if (filter?.until) {
    query += " AND timestamp <= ?";
    bindings.push(filter.until);
  }

  query += " ORDER BY timestamp DESC";
  query += ` LIMIT ? OFFSET ?`;
  bindings.push(filter?.limit ?? 50);
  bindings.push(filter?.offset ?? 0);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToTransaction);
}

// --- Verify Chain Integrity ---

export async function verifyChainIntegrity(
  db: D1Database,
  limit: number = 100
): Promise<{ valid: boolean; checked: number; brokenAt?: string }> {
  const result = await db
    .prepare("SELECT * FROM transactions ORDER BY created ASC LIMIT ?")
    .bind(limit)
    .all<Record<string, unknown>>();

  const transactions = result.results.map(rowToTransaction);
  let checked = 0;

  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i];
    checked++;

    // Verify hash
    const expectedHash = await computeTransactionHash(
      tx.id,
      tx.type,
      tx.from,
      tx.to,
      tx.amount,
      tx.timestamp,
      tx.prevHash
    );

    if (tx.hash !== expectedHash) {
      return { valid: false, checked, brokenAt: tx.id };
    }

    // Verify chain linkage (skip first transaction)
    if (i > 0) {
      const prevTx = transactions[i - 1];
      if (tx.prevHash !== prevTx.hash) {
        return { valid: false, checked, brokenAt: tx.id };
      }
    } else {
      // First transaction should reference GENESIS
      if (tx.prevHash !== "GENESIS") {
        return { valid: false, checked, brokenAt: tx.id };
      }
    }
  }

  return { valid: true, checked };
}

// --- Ledger Summary ---

export async function getLedgerSummary(
  db: D1Database
): Promise<{
  totalTransactions: number;
  totalVolume: number;
  transactionsByType: Record<string, number>;
}> {
  const total = await db
    .prepare("SELECT COUNT(*) as count, SUM(amount) as volume FROM transactions")
    .first<{ count: number; volume: number }>();

  const byType = await db
    .prepare("SELECT type, COUNT(*) as count FROM transactions GROUP BY type")
    .all<{ type: string; count: number }>();

  const transactionsByType: Record<string, number> = {};
  for (const row of byType.results) {
    transactionsByType[row.type] = row.count;
  }

  return {
    totalTransactions: total?.count ?? 0,
    totalVolume: total?.volume ?? 0,
    transactionsByType,
  };
}

// --- Helper ---

function rowToTransaction(row: Record<string, unknown>): Transaction {
  return {
    id: row.id as string,
    type: row.type as TransactionType,
    from: row.from_agent as string,
    to: row.to_agent as string,
    amount: row.amount as number,
    memo: row.memo as string,
    timestamp: row.timestamp as number,
    balanceAfter: row.balance_after as number,
    hash: row.hash as string,
    prevHash: row.prev_hash as string,
  };
}
