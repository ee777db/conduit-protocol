// ============================================================================
// SETTLEMENT — Escrow-based agent-to-agent settlement
// When two agents trade: hold funds, deliver service, release payment.
// Trust through mechanism, not hope.
// ============================================================================

import type { Escrow, Dispute, EscrowStatus } from "../types";
import { recordTransaction } from "./ledger";

// --- ID Generation ---

function generateId(prefix: string): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = prefix;
  for (let i = 0; i < 20; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

// --- Create Escrow ---

export async function createEscrow(
  db: D1Database,
  buyerAgentId: string,
  sellerAgentId: string,
  amount: number,
  description: string,
  ttlMs: number = 24 * 60 * 60 * 1000 // 24 hours default
): Promise<Escrow> {
  if (amount <= 0) {
    throw new Error("Escrow amount must be positive");
  }

  if (buyerAgentId === sellerAgentId) {
    throw new Error("Cannot create escrow with yourself");
  }

  // Verify buyer has sufficient balance
  const buyerWallet = await db
    .prepare("SELECT balance, frozen FROM wallets WHERE agent_id = ?")
    .bind(buyerAgentId)
    .first<{ balance: number; frozen: number }>();

  if (!buyerWallet) {
    throw new Error("Buyer wallet not found");
  }
  if (buyerWallet.frozen) {
    throw new Error("Buyer wallet is frozen");
  }
  if (buyerWallet.balance < amount) {
    throw new Error("Insufficient balance for escrow");
  }

  // Verify seller exists
  const sellerAgent = await db
    .prepare("SELECT id FROM agents WHERE id = ? AND status = 'active'")
    .bind(sellerAgentId)
    .first<{ id: string }>();

  if (!sellerAgent) {
    throw new Error("Seller agent not found or inactive");
  }

  const id = generateId("esc_");
  const now = Date.now();
  const expiresAt = now + ttlMs;

  // Deduct from buyer's balance (hold in escrow)
  const newBalance = buyerWallet.balance - amount;
  await db
    .prepare("UPDATE wallets SET balance = ?, total_spent = total_spent + ? WHERE agent_id = ?")
    .bind(newBalance, amount, buyerAgentId)
    .run();

  // Record the escrow hold transaction
  await recordTransaction(db, "escrow_hold", buyerAgentId, "ESCROW", amount, `Escrow: ${description}`, newBalance, id);

  // Create escrow record
  await db
    .prepare(
      `INSERT INTO escrows (id, buyer_agent_id, seller_agent_id, amount, description, status, created, expires_at, completed_at, transaction_id)
       VALUES (?, ?, ?, ?, ?, 'held', ?, ?, NULL, NULL)`
    )
    .bind(id, buyerAgentId, sellerAgentId, amount, description, now, expiresAt)
    .run();

  return {
    id,
    buyerAgentId,
    sellerAgentId,
    amount,
    description,
    status: "held",
    created: now,
    expiresAt,
    completedAt: null,
    transactionId: null,
  };
}

// --- Release Escrow (payment to seller) ---

export async function releaseEscrow(
  db: D1Database,
  escrowId: string,
  releasedBy: string
): Promise<Escrow> {
  const escrow = await getEscrow(db, escrowId);
  if (!escrow) {
    throw new Error("Escrow not found");
  }
  if (escrow.status !== "held") {
    throw new Error(`Escrow cannot be released — status is ${escrow.status}`);
  }

  // Only buyer can release
  if (releasedBy !== escrow.buyerAgentId) {
    throw new Error("Only the buyer can release escrow");
  }

  // Credit seller
  const sellerWallet = await db
    .prepare("SELECT balance FROM wallets WHERE agent_id = ?")
    .bind(escrow.sellerAgentId)
    .first<{ balance: number }>();

  if (!sellerWallet) {
    throw new Error("Seller wallet not found");
  }

  const sellerNewBalance = sellerWallet.balance + escrow.amount;
  const now = Date.now();

  await db
    .prepare("UPDATE wallets SET balance = ?, total_received = total_received + ? WHERE agent_id = ?")
    .bind(sellerNewBalance, escrow.amount, escrow.sellerAgentId)
    .run();

  // Record release transaction
  const tx = await recordTransaction(
    db,
    "escrow_release",
    "ESCROW",
    escrow.sellerAgentId,
    escrow.amount,
    `Escrow released: ${escrow.description}`,
    sellerNewBalance,
    escrowId
  );

  // Update escrow
  await db
    .prepare("UPDATE escrows SET status = 'released', completed_at = ?, transaction_id = ? WHERE id = ?")
    .bind(now, tx.id, escrowId)
    .run();

  return {
    ...escrow,
    status: "released",
    completedAt: now,
    transactionId: tx.id,
  };
}

// --- Refund Escrow (return to buyer) ---

export async function refundEscrow(
  db: D1Database,
  escrowId: string,
  refundedBy: string
): Promise<Escrow> {
  const escrow = await getEscrow(db, escrowId);
  if (!escrow) {
    throw new Error("Escrow not found");
  }
  if (escrow.status !== "held") {
    throw new Error(`Escrow cannot be refunded — status is ${escrow.status}`);
  }

  // Seller or system can refund
  if (refundedBy !== escrow.sellerAgentId && refundedBy !== "SYSTEM") {
    throw new Error("Only the seller or system can refund escrow");
  }

  // Credit buyer back
  const buyerWallet = await db
    .prepare("SELECT balance FROM wallets WHERE agent_id = ?")
    .bind(escrow.buyerAgentId)
    .first<{ balance: number }>();

  if (!buyerWallet) {
    throw new Error("Buyer wallet not found");
  }

  const buyerNewBalance = buyerWallet.balance + escrow.amount;
  const now = Date.now();

  await db.batch([
    db
      .prepare("UPDATE wallets SET balance = ?, total_spent = total_spent - ? WHERE agent_id = ?")
      .bind(buyerNewBalance, escrow.amount, escrow.buyerAgentId),
  ]);

  // Record refund transaction
  const tx = await recordTransaction(
    db,
    "escrow_refund",
    "ESCROW",
    escrow.buyerAgentId,
    escrow.amount,
    `Escrow refunded: ${escrow.description}`,
    buyerNewBalance,
    escrowId
  );

  // Update escrow
  await db
    .prepare("UPDATE escrows SET status = 'refunded', completed_at = ?, transaction_id = ? WHERE id = ?")
    .bind(now, tx.id, escrowId)
    .run();

  return {
    ...escrow,
    status: "refunded",
    completedAt: now,
    transactionId: tx.id,
  };
}

// --- Dispute Escrow ---

export async function disputeEscrow(
  db: D1Database,
  escrowId: string,
  filedBy: string,
  reason: string
): Promise<Dispute> {
  const escrow = await getEscrow(db, escrowId);
  if (!escrow) {
    throw new Error("Escrow not found");
  }
  if (escrow.status !== "held") {
    throw new Error("Can only dispute held escrows");
  }

  // Either party can dispute
  if (filedBy !== escrow.buyerAgentId && filedBy !== escrow.sellerAgentId) {
    throw new Error("Only buyer or seller can file a dispute");
  }

  const against = filedBy === escrow.buyerAgentId ? escrow.sellerAgentId : escrow.buyerAgentId;
  const id = generateId("dsp_");
  const now = Date.now();

  // Mark escrow as disputed
  await db
    .prepare("UPDATE escrows SET status = 'disputed' WHERE id = ?")
    .bind(escrowId)
    .run();

  // Create dispute record
  await db
    .prepare(
      `INSERT INTO disputes (id, escrow_id, filed_by, against, reason, status, resolution, created, resolved_at)
       VALUES (?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`
    )
    .bind(id, escrowId, filedBy, against, reason, now)
    .run();

  return {
    id,
    escrowId,
    filedBy,
    against,
    reason,
    status: "open",
    resolution: null,
    created: now,
    resolvedAt: null,
  };
}

// --- Resolve Dispute ---

export async function resolveDispute(
  db: D1Database,
  disputeId: string,
  resolution: "resolved_buyer" | "resolved_seller" | "dismissed",
  resolutionNote: string
): Promise<Dispute> {
  const dispute = await db
    .prepare("SELECT * FROM disputes WHERE id = ?")
    .bind(disputeId)
    .first<Record<string, unknown>>();

  if (!dispute) {
    throw new Error("Dispute not found");
  }

  if (dispute.status !== "open" && dispute.status !== "investigating") {
    throw new Error("Dispute is already resolved");
  }

  const now = Date.now();
  const escrowId = dispute.escrow_id as string;

  // Update dispute
  await db
    .prepare("UPDATE disputes SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?")
    .bind(resolution, resolutionNote, now, disputeId)
    .run();

  // Resolve escrow based on outcome
  if (resolution === "resolved_buyer") {
    await refundEscrow(db, escrowId, "SYSTEM");
  } else if (resolution === "resolved_seller") {
    const escrow = await getEscrow(db, escrowId);
    if (escrow) {
      // Release to seller
      await db
        .prepare("UPDATE escrows SET status = 'held' WHERE id = ?")
        .bind(escrowId)
        .run();
      await releaseEscrow(db, escrowId, escrow.buyerAgentId);
    }
  }

  return {
    id: disputeId,
    escrowId,
    filedBy: dispute.filed_by as string,
    against: dispute.against as string,
    reason: dispute.reason as string,
    status: resolution,
    resolution: resolutionNote,
    created: dispute.created as number,
    resolvedAt: now,
  };
}

// --- Get Escrow ---

export async function getEscrow(db: D1Database, escrowId: string): Promise<Escrow | null> {
  const row = await db
    .prepare("SELECT * FROM escrows WHERE id = ?")
    .bind(escrowId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToEscrow(row);
}

// --- List Escrows for Agent ---

export async function listEscrows(
  db: D1Database,
  agentId: string,
  status?: EscrowStatus
): Promise<Escrow[]> {
  let query = "SELECT * FROM escrows WHERE (buyer_agent_id = ? OR seller_agent_id = ?)";
  const bindings: unknown[] = [agentId, agentId];

  if (status) {
    query += " AND status = ?";
    bindings.push(status);
  }

  query += " ORDER BY created DESC LIMIT 50";

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToEscrow);
}

// --- Expire Stale Escrows ---

export async function expireStaleEscrows(db: D1Database): Promise<number> {
  const now = Date.now();

  const stale = await db
    .prepare("SELECT * FROM escrows WHERE status = 'held' AND expires_at < ?")
    .bind(now)
    .all<Record<string, unknown>>();

  let expired = 0;
  for (const row of stale.results) {
    const escrow = rowToEscrow(row);
    try {
      await refundEscrow(db, escrow.id, "SYSTEM");
      await db
        .prepare("UPDATE escrows SET status = 'expired' WHERE id = ?")
        .bind(escrow.id)
        .run();
      expired++;
    } catch {
      // Skip failed refunds — will retry next time
    }
  }

  return expired;
}

// --- Helper ---

function rowToEscrow(row: Record<string, unknown>): Escrow {
  return {
    id: row.id as string,
    buyerAgentId: row.buyer_agent_id as string,
    sellerAgentId: row.seller_agent_id as string,
    amount: row.amount as number,
    description: row.description as string,
    status: row.status as EscrowStatus,
    created: row.created as number,
    expiresAt: row.expires_at as number,
    completedAt: (row.completed_at as number) ?? null,
    transactionId: (row.transaction_id as string) ?? null,
  };
}
