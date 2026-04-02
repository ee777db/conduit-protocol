// ============================================================================
// AGENT WALLET — Create, fund, transact
// Every registered agent gets a wallet. Every wallet holds YIN.
// ============================================================================

import type { Env, AgentWallet, Transaction } from "../types";
import { recordTransaction } from "./ledger";
import { checkLimits, recordSpend } from "./limits";

// --- Create Wallet ---

export async function createWallet(
  db: D1Database,
  agentId: string,
  env: Env
): Promise<AgentWallet> {
  // Verify agent exists
  const agent = await db
    .prepare("SELECT id FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ id: string }>();

  if (!agent) {
    throw new Error("Agent not found");
  }

  // Check if wallet already exists
  const existing = await db
    .prepare("SELECT agent_id FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<{ agent_id: string }>();

  if (existing) {
    throw new Error("Wallet already exists for this agent");
  }

  const now = Date.now();
  const initialBalance = parseFloat(env.INITIAL_BALANCE);
  const dailyLimit = parseFloat(env.DEFAULT_DAILY_LIMIT);
  const perTxLimit = parseFloat(env.DEFAULT_PER_TX_LIMIT);
  const today = new Date().toISOString().split("T")[0];

  await db
    .prepare(
      `INSERT INTO wallets (agent_id, balance, currency, daily_limit, per_transaction_limit, total_spent, total_received, spent_today, spent_today_date, frozen, created)
       VALUES (?, ?, 'USDC', ?, ?, 0, ?, 0, ?, 0, ?)`
    )
    .bind(agentId, initialBalance, dailyLimit, perTxLimit, initialBalance, today, now)
    .run();

  // Record the initial deposit
  await recordTransaction(
    db,
    "deposit",
    "SYSTEM",
    agentId,
    initialBalance,
    "Initial balance — welcome to the agent economy",
    initialBalance
  );

  return {
    agentId,
    balance: initialBalance,
    currency: "USDC",
    dailyLimit,
    perTransactionLimit: perTxLimit,
    totalSpent: 0,
    totalReceived: initialBalance,
    frozen: false,
    created: now,
  };
}

// --- Get Balance ---

export async function getBalance(db: D1Database, agentId: string): Promise<AgentWallet | null> {
  const row = await db
    .prepare("SELECT * FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToWallet(row);
}

// --- Deposit ---

export async function deposit(
  db: D1Database,
  agentId: string,
  amount: number,
  source: string
): Promise<Transaction> {
  if (amount <= 0) {
    throw new Error("Amount must be positive");
  }

  const wallet = await getBalance(db, agentId);
  if (!wallet) {
    throw new Error("Wallet not found");
  }
  if (wallet.frozen) {
    throw new Error("Wallet is frozen");
  }

  const newBalance = wallet.balance + amount;

  await db
    .prepare(
      "UPDATE wallets SET balance = ?, total_received = total_received + ? WHERE agent_id = ?"
    )
    .bind(newBalance, amount, agentId)
    .run();

  return recordTransaction(db, "deposit", source, agentId, amount, `Deposit from ${source}`, newBalance);
}

// --- Withdraw ---

export async function withdraw(
  db: D1Database,
  agentId: string,
  amount: number,
  destination: string
): Promise<Transaction> {
  if (amount <= 0) {
    throw new Error("Amount must be positive");
  }

  const wallet = await getBalance(db, agentId);
  if (!wallet) {
    throw new Error("Wallet not found");
  }
  if (wallet.frozen) {
    throw new Error("Wallet is frozen");
  }

  // Check limits
  const limitCheck = await checkLimits(db, agentId, amount);
  if (!limitCheck.allowed) {
    throw new Error(`Withdrawal denied: ${limitCheck.reason}`);
  }

  if (wallet.balance < amount) {
    throw new Error("Insufficient balance");
  }

  const newBalance = wallet.balance - amount;

  await db
    .prepare(
      "UPDATE wallets SET balance = ?, total_spent = total_spent + ? WHERE agent_id = ?"
    )
    .bind(newBalance, amount, agentId)
    .run();

  await recordSpend(db, agentId, amount);

  return recordTransaction(db, "withdrawal", agentId, destination, amount, `Withdrawal to ${destination}`, newBalance);
}

// --- Transfer ---

export async function transfer(
  db: D1Database,
  fromAgentId: string,
  toAgentId: string,
  amount: number,
  memo: string
): Promise<Transaction> {
  if (amount <= 0) {
    throw new Error("Amount must be positive");
  }

  if (fromAgentId === toAgentId) {
    throw new Error("Cannot transfer to yourself");
  }

  const fromWallet = await getBalance(db, fromAgentId);
  if (!fromWallet) {
    throw new Error("Sender wallet not found");
  }
  if (fromWallet.frozen) {
    throw new Error("Sender wallet is frozen");
  }

  const toWallet = await getBalance(db, toAgentId);
  if (!toWallet) {
    throw new Error("Recipient wallet not found");
  }
  if (toWallet.frozen) {
    throw new Error("Recipient wallet is frozen");
  }

  // Check sender limits
  const limitCheck = await checkLimits(db, fromAgentId, amount, toAgentId);
  if (!limitCheck.allowed) {
    throw new Error(`Transfer denied: ${limitCheck.reason}`);
  }

  if (fromWallet.balance < amount) {
    throw new Error("Insufficient balance");
  }

  const senderNewBalance = fromWallet.balance - amount;
  const recipientNewBalance = toWallet.balance + amount;

  // Update both wallets atomically via batch
  await db.batch([
    db
      .prepare(
        "UPDATE wallets SET balance = ?, total_spent = total_spent + ? WHERE agent_id = ?"
      )
      .bind(senderNewBalance, amount, fromAgentId),
    db
      .prepare(
        "UPDATE wallets SET balance = ?, total_received = total_received + ? WHERE agent_id = ?"
      )
      .bind(recipientNewBalance, amount, toAgentId),
  ]);

  await recordSpend(db, fromAgentId, amount);

  return recordTransaction(db, "transfer", fromAgentId, toAgentId, amount, memo, senderNewBalance);
}

// --- Freeze Wallet ---

export async function freezeWallet(
  db: D1Database,
  agentId: string,
  _reason: string
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE wallets SET frozen = 1 WHERE agent_id = ? AND frozen = 0")
    .bind(agentId)
    .run();

  return result.meta.changes > 0;
}

// --- Unfreeze Wallet ---

export async function unfreezeWallet(db: D1Database, agentId: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE wallets SET frozen = 0 WHERE agent_id = ? AND frozen = 1")
    .bind(agentId)
    .run();

  return result.meta.changes > 0;
}

// --- Helper ---

function rowToWallet(row: Record<string, unknown>): AgentWallet {
  return {
    agentId: row.agent_id as string,
    balance: row.balance as number,
    currency: "USDC",
    dailyLimit: row.daily_limit as number,
    perTransactionLimit: row.per_transaction_limit as number,
    totalSpent: row.total_spent as number,
    totalReceived: row.total_received as number,
    frozen: (row.frozen as number) === 1,
    created: row.created as number,
  };
}
