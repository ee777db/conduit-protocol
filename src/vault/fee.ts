// ============================================================================
// FEE — Monetization layer
//
// Model: float + ultra-thin border fee.
//
// Internal transfers (agent → agent): FREE. Always.
// On-chain border crossings (deposit from chain, withdraw to chain): 0.1%
// The protocol sustains itself on float yield from deposited USDC.
//
// Where fees go: a system treasury wallet ("TREASURY").
// The treasury balance is visible on-chain (audit log) — we hide nothing.
// ============================================================================

export const TREASURY_ID = "TREASURY";

// Fee rates — only applied at the chain boundary
export const FEE_RATES = {
  onchain_deposit:  0.001,   // 0.1% when USDC crosses in from a chain
  onchain_withdraw: 0.001,   // 0.1% when USDC crosses out to a chain
  internal:         0,       // agent-to-agent: free
  stream_settle:    0,       // streaming settlements: free
  channel_close:    0,       // channel settlements: free
  invoice_internal: 0,       // internal invoices: free
};

export type FeeType = keyof typeof FEE_RATES;

export interface FeeResult {
  gross: number;     // amount before fee
  fee: number;       // fee deducted
  net: number;       // amount received by recipient
  feeType: FeeType;
}

// ============================================================================
// Calculate fee — pure, no DB side effects
// ============================================================================

export function calculateFee(amount: number, feeType: FeeType): FeeResult {
  const rate = FEE_RATES[feeType] ?? 0;
  const fee  = Math.round(amount * rate * 1_000_000) / 1_000_000; // 6 decimal precision (USDC)
  return {
    gross: amount,
    fee,
    net: amount - fee,
    feeType,
  };
}

// ============================================================================
// Collect fee — debit the fee from a completed transaction and credit TREASURY
// Call this AFTER the main transaction has settled.
// ============================================================================

export async function collectFee(
  db: D1Database,
  fromAgentId: string,
  feeResult: FeeResult
): Promise<void> {
  if (feeResult.fee <= 0) return;  // nothing to collect

  // Ensure treasury wallet exists (create lazily if needed)
  const treasury = await db
    .prepare("SELECT agent_id FROM wallets WHERE agent_id = ?")
    .bind(TREASURY_ID)
    .first();

  if (!treasury) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO wallets
           (agent_id, balance, currency, daily_limit, per_transaction_limit,
            total_spent, total_received, spent_today, spent_today_date, frozen, created)
         VALUES (?, 0, 'USDC', 999999999, 999999999, 0, 0, 0, '', 0, ?)`
      )
      .bind(TREASURY_ID, Date.now())
      .run();
  }

  // Deduct from sender, credit treasury — both atomically
  await db.batch([
    db
      .prepare("UPDATE wallets SET balance = balance - ?, total_spent = total_spent + ? WHERE agent_id = ?")
      .bind(feeResult.fee, feeResult.fee, fromAgentId),
    db
      .prepare("UPDATE wallets SET balance = balance + ?, total_received = total_received + ? WHERE agent_id = ?")
      .bind(feeResult.fee, feeResult.fee, TREASURY_ID),
  ]);

  // Record in ledger for full transparency
  const { recordTransaction } = await import("./ledger");
  await recordTransaction(
    db,
    "fee",
    fromAgentId,
    TREASURY_ID,
    feeResult.fee,
    `${feeResult.feeType} fee (${(FEE_RATES[feeResult.feeType] * 100).toFixed(1)}%)`,
    0  // balance-after tracked per-wallet, not here
  );
}

// ============================================================================
// Get treasury balance
// ============================================================================

export async function getTreasuryBalance(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT balance FROM wallets WHERE agent_id = ?")
    .bind(TREASURY_ID)
    .first<{ balance: number }>();
  return row?.balance ?? 0;
}
