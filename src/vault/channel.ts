// ============================================================================
// PAYMENT CHANNELS — Bilateral off-chain value channels
// Open a tab with a peer. Transact freely. Settle once when done.
//
// Like Lightning Network channels, but settled against the internal YIN ledger.
// Great for high-frequency agent pairs (e.g., orchestrator ↔ sub-agent).
//
// The net flow determines the final settlement:
//   netFlow > 0  →  agentA owes agentB
//   netFlow < 0  →  agentB owes agentA
//   netFlow = 0  →  no transfer needed, channel closes clean
// ============================================================================

import { transfer } from "./wallet";

export type ChannelStatus = "open" | "closing" | "closed";

export interface PaymentChannel {
  id: string;
  agentA: string;
  agentB: string;
  // Each party's signed credit limit within the channel
  limitA: number;   // max agentA can owe agentB
  limitB: number;   // max agentB can owe agentA
  netFlow: number;  // positive = agentA→agentB, negative = agentB→agentA
  txCount: number;  // off-chain updates since last settlement
  status: ChannelStatus;
  openedAt: number;
  closedAt: number | null;
  settledTxId: string | null;
}

function generateId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "ch_" + Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ============================================================================
// Open
// ============================================================================

export async function openChannel(
  db: D1Database,
  agentA: string,
  params: {
    agentB: string;
    limitA?: number;  // how much A is willing to owe B (default: 1000 YIN)
    limitB?: number;  // how much B is willing to owe A (default: 1000 YIN)
  }
): Promise<PaymentChannel> {
  if (agentA === params.agentB) throw new Error("Cannot open a channel with yourself");

  // Canonical ordering: lower ID is always agentA to prevent duplicates
  const [a, b] = agentA < params.agentB ? [agentA, params.agentB] : [params.agentB, agentA];

  // Check for existing open channel
  const existing = await db
    .prepare("SELECT id FROM payment_channels WHERE agent_a = ? AND agent_b = ? AND status != 'closed'")
    .bind(a, b)
    .first();

  if (existing) throw new Error("An active channel already exists between these agents");

  const id    = generateId();
  const now   = Date.now();
  const limA  = params.limitA ?? 1000;
  const limB  = params.limitB ?? 1000;

  await db
    .prepare(
      `INSERT INTO payment_channels
         (id, agent_a, agent_b, limit_a, limit_b, net_flow, tx_count, status, opened_at, closed_at, settled_tx_id)
       VALUES (?, ?, ?, ?, ?, 0, 0, 'open', ?, NULL, NULL)`
    )
    .bind(id, a, b, limA, limB, now)
    .run();

  return { id, agentA: a, agentB: b, limitA: limA, limitB: limB, netFlow: 0, txCount: 0, status: "open", openedAt: now, closedAt: null, settledTxId: null };
}

// ============================================================================
// Get / List
// ============================================================================

export async function getChannel(db: D1Database, channelId: string): Promise<PaymentChannel | null> {
  const row = await db
    .prepare("SELECT * FROM payment_channels WHERE id = ?")
    .bind(channelId)
    .first<Record<string, unknown>>();
  return row ? rowToChannel(row) : null;
}

export async function listChannels(db: D1Database, agentId: string): Promise<PaymentChannel[]> {
  const result = await db
    .prepare("SELECT * FROM payment_channels WHERE agent_a = ? OR agent_b = ? ORDER BY opened_at DESC LIMIT 100")
    .bind(agentId, agentId)
    .all<Record<string, unknown>>();
  return result.results.map(rowToChannel);
}

// ============================================================================
// Update — record an off-chain payment (no money moves yet)
// ============================================================================

export async function updateChannel(
  db: D1Database,
  channelId: string,
  fromAgentId: string,
  amount: number          // how much fromAgent is paying to the other party
): Promise<PaymentChannel> {
  if (amount <= 0) throw new Error("Amount must be positive");

  const ch = await getChannel(db, channelId);
  if (!ch)                   throw new Error("Channel not found");
  if (ch.status !== "open")  throw new Error("Channel is not open");

  if (fromAgentId !== ch.agentA && fromAgentId !== ch.agentB) {
    throw new Error("Not a participant in this channel");
  }

  // agentA paying increases netFlow; agentB paying decreases it
  const fromIsA   = fromAgentId === ch.agentA;
  const newFlow   = fromIsA ? ch.netFlow + amount : ch.netFlow - amount;

  // Enforce limits
  if (newFlow > ch.limitA)  throw new Error(`Exceeds channel limit for agentA (max ${ch.limitA} YIN)`);
  if (newFlow < -ch.limitB) throw new Error(`Exceeds channel limit for agentB (max ${ch.limitB} YIN)`);

  await db
    .prepare("UPDATE payment_channels SET net_flow = ?, tx_count = tx_count + 1 WHERE id = ?")
    .bind(newFlow, channelId)
    .run();

  return { ...ch, netFlow: newFlow, txCount: ch.txCount + 1 };
}

// ============================================================================
// Close — settle net position, then close
// ============================================================================

export async function closeChannel(
  db: D1Database,
  channelId: string,
  requesterId: string
): Promise<{ channel: PaymentChannel; txId: string | null }> {
  const ch = await getChannel(db, channelId);
  if (!ch)                    throw new Error("Channel not found");
  if (ch.status === "closed") throw new Error("Channel is already closed");

  if (requesterId !== ch.agentA && requesterId !== ch.agentB) {
    throw new Error("Only a channel participant can close it");
  }

  await db.prepare("UPDATE payment_channels SET status = 'closing' WHERE id = ?").bind(channelId).run();

  let txId: string | null = null;

  if (Math.abs(ch.netFlow) >= 0.000_1) {
    const payer  = ch.netFlow > 0 ? ch.agentA : ch.agentB;
    const payee  = ch.netFlow > 0 ? ch.agentB : ch.agentA;
    const amount = Math.abs(ch.netFlow);

    const tx = await transfer(db, payer, payee, amount, `Channel ${channelId} settlement (${ch.txCount} off-chain txs)`);
    txId = tx.id;
  }

  const now = Date.now();
  await db
    .prepare("UPDATE payment_channels SET status = 'closed', closed_at = ?, settled_tx_id = ? WHERE id = ?")
    .bind(now, txId, channelId)
    .run();

  return {
    channel: { ...ch, status: "closed", closedAt: now, settledTxId: txId },
    txId,
  };
}

// ============================================================================
// Helper
// ============================================================================

function rowToChannel(row: Record<string, unknown>): PaymentChannel {
  return {
    id:           row.id as string,
    agentA:       row.agent_a as string,
    agentB:       row.agent_b as string,
    limitA:       row.limit_a as number,
    limitB:       row.limit_b as number,
    netFlow:      row.net_flow as number,
    txCount:      row.tx_count as number,
    status:       row.status as ChannelStatus,
    openedAt:     row.opened_at as number,
    closedAt:     row.closed_at as number | null,
    settledTxId:  row.settled_tx_id as string | null,
  };
}
