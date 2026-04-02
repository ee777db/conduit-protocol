// ============================================================================
// SPENDING LIMITS — Configurable guardrails for agent spending
// Even autonomous agents need fiscal discipline.
// ============================================================================

import type { SpendingLimits } from "../types";

// --- Check Limits ---

export async function checkLimits(
  db: D1Database,
  agentId: string,
  amount: number,
  counterpartyId?: string
): Promise<{ allowed: boolean; reason?: string }> {
  const wallet = await db
    .prepare("SELECT * FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!wallet) {
    return { allowed: false, reason: "Wallet not found" };
  }

  if (wallet.frozen) {
    return { allowed: false, reason: "Wallet is frozen" };
  }

  // Per-transaction limit
  const perTxLimit = wallet.per_transaction_limit as number;
  if (amount > perTxLimit) {
    return { allowed: false, reason: `Amount ${amount} exceeds per-transaction limit of ${perTxLimit}` };
  }

  // Daily limit
  const dailyLimit = wallet.daily_limit as number;
  const today = new Date().toISOString().split("T")[0];
  let spentToday = wallet.spent_today as number;

  // Reset daily counter if it's a new day
  if ((wallet.spent_today_date as string) !== today) {
    spentToday = 0;
  }

  if (spentToday + amount > dailyLimit) {
    return {
      allowed: false,
      reason: `Would exceed daily limit. Spent today: ${spentToday}, limit: ${dailyLimit}, requested: ${amount}`,
    };
  }

  // Check blacklist (stored in agent metadata)
  if (counterpartyId) {
    const agent = await db
      .prepare("SELECT metadata FROM agents WHERE id = ?")
      .bind(agentId)
      .first<{ metadata: string }>();

    if (agent) {
      const metadata = JSON.parse(agent.metadata);
      const blacklist: string[] = metadata.blacklist ?? [];
      const whitelist: string[] = metadata.whitelist ?? [];

      if (blacklist.includes(counterpartyId)) {
        return { allowed: false, reason: "Counterparty is blacklisted" };
      }

      // If whitelist is non-empty, counterparty must be on it
      if (whitelist.length > 0 && !whitelist.includes(counterpartyId)) {
        return { allowed: false, reason: "Counterparty is not on whitelist" };
      }
    }
  }

  return { allowed: true };
}

// --- Record Spend (update daily tracker) ---

export async function recordSpend(
  db: D1Database,
  agentId: string,
  amount: number
): Promise<void> {
  const today = new Date().toISOString().split("T")[0];

  const wallet = await db
    .prepare("SELECT spent_today_date FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<{ spent_today_date: string }>();

  if (!wallet) return;

  if (wallet.spent_today_date === today) {
    // Same day: increment
    await db
      .prepare("UPDATE wallets SET spent_today = spent_today + ? WHERE agent_id = ?")
      .bind(amount, agentId)
      .run();
  } else {
    // New day: reset and set
    await db
      .prepare("UPDATE wallets SET spent_today = ?, spent_today_date = ? WHERE agent_id = ?")
      .bind(amount, today, agentId)
      .run();
  }
}

// --- Get Spending Limits ---

export async function getSpendingLimits(
  db: D1Database,
  agentId: string
): Promise<SpendingLimits | null> {
  const wallet = await db
    .prepare("SELECT * FROM wallets WHERE agent_id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!wallet) return null;

  const agent = await db
    .prepare("SELECT metadata FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ metadata: string }>();

  const metadata = agent ? JSON.parse(agent.metadata) : {};

  return {
    agentId,
    dailyLimit: wallet.daily_limit as number,
    perTransactionLimit: wallet.per_transaction_limit as number,
    approvalThreshold: metadata.approvalThreshold ?? (wallet.daily_limit as number) * 0.5,
    cooldownMs: metadata.cooldownMs ?? 0,
    lastLargeTransaction: metadata.lastLargeTransaction ?? 0,
    whitelist: metadata.whitelist ?? [],
    blacklist: metadata.blacklist ?? [],
  };
}

// --- Update Spending Limits ---

export async function updateSpendingLimits(
  db: D1Database,
  agentId: string,
  updates: {
    dailyLimit?: number;
    perTransactionLimit?: number;
    approvalThreshold?: number;
    cooldownMs?: number;
    whitelist?: string[];
    blacklist?: string[];
  }
): Promise<boolean> {
  const statements: D1PreparedStatement[] = [];

  if (updates.dailyLimit !== undefined || updates.perTransactionLimit !== undefined) {
    const fields: string[] = [];
    const values: unknown[] = [];

    if (updates.dailyLimit !== undefined) {
      fields.push("daily_limit = ?");
      values.push(updates.dailyLimit);
    }
    if (updates.perTransactionLimit !== undefined) {
      fields.push("per_transaction_limit = ?");
      values.push(updates.perTransactionLimit);
    }

    values.push(agentId);
    statements.push(
      db.prepare(`UPDATE wallets SET ${fields.join(", ")} WHERE agent_id = ?`).bind(...values)
    );
  }

  // Store extended limits in agent metadata
  if (
    updates.approvalThreshold !== undefined ||
    updates.cooldownMs !== undefined ||
    updates.whitelist !== undefined ||
    updates.blacklist !== undefined
  ) {
    const agent = await db
      .prepare("SELECT metadata FROM agents WHERE id = ?")
      .bind(agentId)
      .first<{ metadata: string }>();

    if (!agent) return false;

    const metadata = JSON.parse(agent.metadata);

    if (updates.approvalThreshold !== undefined) metadata.approvalThreshold = updates.approvalThreshold;
    if (updates.cooldownMs !== undefined) metadata.cooldownMs = updates.cooldownMs;
    if (updates.whitelist !== undefined) metadata.whitelist = updates.whitelist;
    if (updates.blacklist !== undefined) metadata.blacklist = updates.blacklist;

    statements.push(
      db
        .prepare("UPDATE agents SET metadata = ?, updated = ? WHERE id = ?")
        .bind(JSON.stringify(metadata), Date.now(), agentId)
    );
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }

  return true;
}
