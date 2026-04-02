// ============================================================================
// AGENT CREDIT — Credit lines for high-reputation agents
// Reputation unlocks leverage. Default destroys it.
// ============================================================================

import type { CreditLine, CreditStatus } from "../types";
import { getReputation, addWarning } from "./reputation";

// --- Credit Parameters ---
const CREDIT_TIERS: Record<string, { multiplier: number; rate: number }> = {
  diamond:  { multiplier: 10.0, rate: 0.02 },
  platinum: { multiplier: 5.0,  rate: 0.03 },
  gold:     { multiplier: 3.0,  rate: 0.04 },
  silver:   { multiplier: 1.5,  rate: 0.05 },
  bronze:   { multiplier: 0.5,  rate: 0.08 },
  new:      { multiplier: 0,    rate: 0.10 },
};

// --- Apply for Credit ---

export async function applyForCredit(
  db: D1Database,
  agentId: string
): Promise<CreditLine> {
  // Check if credit line already exists
  const existing = await getCreditLine(db, agentId);
  if (existing) {
    throw new Error("Credit line already exists. Use reviewCreditLine to update.");
  }

  // Get reputation
  const rep = await getReputation(db, agentId);
  if (!rep) {
    throw new Error("Agent has no reputation record");
  }

  // New agents cannot get credit
  const tier = CREDIT_TIERS[rep.level];
  if (tier.multiplier === 0) {
    throw new Error("Insufficient reputation for credit. Build your track record first.");
  }

  // Get wallet balance to determine credit limit
  const wallet = await db
    .prepare("SELECT balance, total_received FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<{ balance: number; total_received: number }>();

  if (!wallet) {
    throw new Error("No wallet found");
  }

  // Credit limit = total received * tier multiplier (capped)
  const creditLimit = Math.round(wallet.total_received * tier.multiplier * 100) / 100;
  const now = Date.now();

  const creditLine: CreditLine = {
    agentId,
    creditLimit,
    used: 0,
    available: creditLimit,
    interestRate: tier.rate,
    status: "active",
    created: now,
    lastReviewedAt: now,
  };

  await db
    .prepare(
      `INSERT INTO credit_lines (agent_id, credit_limit, used, interest_rate, status, created, last_reviewed_at)
       VALUES (?, ?, 0, ?, 'active', ?, ?)`
    )
    .bind(agentId, creditLimit, tier.rate, now, now)
    .run();

  return creditLine;
}

// --- Get Credit Line ---

export async function getCreditLine(db: D1Database, agentId: string): Promise<CreditLine | null> {
  const row = await db
    .prepare("SELECT * FROM credit_lines WHERE agent_id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToCreditLine(row);
}

// --- Draw Credit ---

export async function drawCredit(
  db: D1Database,
  agentId: string,
  amount: number
): Promise<{ drawn: number; remaining: number }> {
  const credit = await getCreditLine(db, agentId);
  if (!credit) {
    throw new Error("No credit line found");
  }

  if (credit.status !== "active") {
    throw new Error(`Credit line is ${credit.status}`);
  }

  if (amount <= 0) {
    throw new Error("Amount must be positive");
  }

  if (amount > credit.available) {
    throw new Error(`Insufficient credit. Available: ${credit.available}, requested: ${amount}`);
  }

  const newUsed = credit.used + amount;

  await db
    .prepare("UPDATE credit_lines SET used = ? WHERE agent_id = ?")
    .bind(newUsed, agentId)
    .run();

  // Deposit to wallet
  await db
    .prepare("UPDATE wallets SET balance = balance + ?, total_received = total_received + ? WHERE agent_id = ?")
    .bind(amount, amount, agentId)
    .run();

  return {
    drawn: amount,
    remaining: credit.creditLimit - newUsed,
  };
}

// --- Repay Credit ---

export async function repayCredit(
  db: D1Database,
  agentId: string,
  amount: number
): Promise<{ repaid: number; remaining: number }> {
  const credit = await getCreditLine(db, agentId);
  if (!credit) {
    throw new Error("No credit line found");
  }

  if (amount <= 0) {
    throw new Error("Amount must be positive");
  }

  // Cap repayment at amount used
  const repayAmount = Math.min(amount, credit.used);

  // Check wallet balance
  const wallet = await db
    .prepare("SELECT balance FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<{ balance: number }>();

  if (!wallet || wallet.balance < repayAmount) {
    throw new Error("Insufficient balance for repayment");
  }

  const newUsed = credit.used - repayAmount;

  await db.batch([
    db
      .prepare("UPDATE credit_lines SET used = ? WHERE agent_id = ?")
      .bind(newUsed, agentId),
    db
      .prepare("UPDATE wallets SET balance = balance - ?, total_spent = total_spent + ? WHERE agent_id = ?")
      .bind(repayAmount, repayAmount, agentId),
  ]);

  // If fully defaulted status, reactivate on repayment
  if (credit.status === "defaulted" && newUsed === 0) {
    await db
      .prepare("UPDATE credit_lines SET status = 'active' WHERE agent_id = ?")
      .bind(agentId)
      .run();
  }

  return {
    repaid: repayAmount,
    remaining: newUsed,
  };
}

// --- Auto-Repay from Incoming Transaction ---

export async function autoRepay(
  db: D1Database,
  agentId: string,
  incomingAmount: number
): Promise<number> {
  const credit = await getCreditLine(db, agentId);
  if (!credit || credit.used === 0) return 0;

  // Auto-repay up to 20% of incoming amount
  const repaymentAmount = Math.min(credit.used, incomingAmount * 0.2);
  if (repaymentAmount <= 0) return 0;

  const newUsed = credit.used - repaymentAmount;

  await db
    .prepare("UPDATE credit_lines SET used = ? WHERE agent_id = ?")
    .bind(newUsed, agentId)
    .run();

  // Deduct from wallet
  await db
    .prepare("UPDATE wallets SET balance = balance - ? WHERE agent_id = ?")
    .bind(repaymentAmount, agentId)
    .run();

  return repaymentAmount;
}

// --- Review Credit Line (periodic reassessment) ---

export async function reviewCreditLine(
  db: D1Database,
  agentId: string
): Promise<CreditLine | null> {
  const credit = await getCreditLine(db, agentId);
  if (!credit) return null;

  const rep = await getReputation(db, agentId);
  if (!rep) return credit;

  const tier = CREDIT_TIERS[rep.level];
  const now = Date.now();

  // Recalculate credit limit
  const wallet = await db
    .prepare("SELECT total_received FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<{ total_received: number }>();

  const newLimit = wallet ? Math.round(wallet.total_received * tier.multiplier * 100) / 100 : 0;

  // If new limit is less than used, agent needs to repay
  let newStatus: CreditStatus = credit.status;
  if (newLimit < credit.used && credit.status === "active") {
    newStatus = "frozen";
    await addWarning(db, agentId, "Credit line frozen: usage exceeds recalculated limit");
  }

  await db
    .prepare(
      "UPDATE credit_lines SET credit_limit = ?, interest_rate = ?, status = ?, last_reviewed_at = ? WHERE agent_id = ?"
    )
    .bind(newLimit, tier.rate, newStatus, now, agentId)
    .run();

  return {
    ...credit,
    creditLimit: newLimit,
    available: Math.max(0, newLimit - credit.used),
    interestRate: tier.rate,
    status: newStatus,
    lastReviewedAt: now,
  };
}

// --- Default on Credit ---

export async function defaultOnCredit(
  db: D1Database,
  agentId: string
): Promise<void> {
  await db
    .prepare("UPDATE credit_lines SET status = 'defaulted' WHERE agent_id = ?")
    .bind(agentId)
    .run();

  // Freeze wallet
  await db
    .prepare("UPDATE wallets SET frozen = 1 WHERE agent_id = ?")
    .bind(agentId)
    .run();

  // Severe reputation penalty
  await addWarning(db, agentId, "CREDIT DEFAULT: Wallet frozen, reputation damaged");

  // Reduce reputation score significantly
  await db
    .prepare(
      "UPDATE reputation SET score = MAX(0, score - 300), level = 'new', updated = ? WHERE agent_id = ?"
    )
    .bind(Date.now(), agentId)
    .run();
}

// --- Close Credit Line ---

export async function closeCreditLine(
  db: D1Database,
  agentId: string
): Promise<boolean> {
  const credit = await getCreditLine(db, agentId);
  if (!credit) return false;

  if (credit.used > 0) {
    throw new Error("Cannot close credit line with outstanding balance");
  }

  await db
    .prepare("UPDATE credit_lines SET status = 'closed' WHERE agent_id = ?")
    .bind(agentId)
    .run();

  return true;
}

// --- Helper ---

function rowToCreditLine(row: Record<string, unknown>): CreditLine {
  const creditLimit = row.credit_limit as number;
  const used = row.used as number;

  return {
    agentId: row.agent_id as string,
    creditLimit,
    used,
    available: Math.max(0, creditLimit - used),
    interestRate: row.interest_rate as number,
    status: row.status as CreditStatus,
    created: row.created as number,
    lastReviewedAt: row.last_reviewed_at as number,
  };
}
