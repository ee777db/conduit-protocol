// ============================================================================
// PAYMENT STREAMS — Metered, ongoing payments for AI services
// Pay-per-token. Pay-per-second. Pay-per-request. Pay-per-compute-unit.
//
// The pattern: open a stream → service runs → payee ticks units consumed →
// either party settles accumulated balance → close when done.
//
// Agents running inference, data pipelines, or long-running tasks use this
// instead of creating hundreds of individual invoices.
// ============================================================================

import { transfer } from "./wallet";

export type StreamUnit   = "second" | "token" | "request" | "compute_unit" | "byte";
export type StreamStatus = "active" | "paused" | "closed";

export interface PaymentStream {
  id: string;
  payerAgentId: string;
  payeeAgentId: string;
  rate: number;           // YIN per unit
  unit: StreamUnit;
  accumulated: number;    // YIN owed but not yet settled
  totalUnits: number;     // cumulative units consumed since open
  totalPaid: number;      // cumulative YIN settled
  status: StreamStatus;
  openedAt: number;
  lastSettledAt: number;
  closedAt: number | null;
  metadata: Record<string, unknown>;
}

function generateId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "stream_" + Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ============================================================================
// Open
// ============================================================================

export async function openStream(
  db: D1Database,
  payerAgentId: string,
  params: {
    payeeAgentId: string;
    rate: number;
    unit: StreamUnit;
    metadata?: Record<string, unknown>;
  }
): Promise<PaymentStream> {
  if (payerAgentId === params.payeeAgentId) throw new Error("Cannot open a stream to yourself");
  if (params.rate <= 0)                     throw new Error("Rate must be positive");

  const id  = generateId();
  const now = Date.now();

  await db
    .prepare(
      `INSERT INTO payment_streams
         (id, payer_agent_id, payee_agent_id, rate, unit, accumulated, total_units,
          total_paid, status, opened_at, last_settled_at, closed_at, metadata)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'active', ?, ?, NULL, ?)`
    )
    .bind(id, payerAgentId, params.payeeAgentId, params.rate, params.unit, now, now, JSON.stringify(params.metadata ?? {}))
    .run();

  return {
    id,
    payerAgentId,
    payeeAgentId:  params.payeeAgentId,
    rate:          params.rate,
    unit:          params.unit,
    accumulated:   0,
    totalUnits:    0,
    totalPaid:     0,
    status:        "active",
    openedAt:      now,
    lastSettledAt: now,
    closedAt:      null,
    metadata:      params.metadata ?? {},
  };
}

// ============================================================================
// Get / List
// ============================================================================

export async function getStream(db: D1Database, streamId: string): Promise<PaymentStream | null> {
  const row = await db
    .prepare("SELECT * FROM payment_streams WHERE id = ?")
    .bind(streamId)
    .first<Record<string, unknown>>();
  return row ? rowToStream(row) : null;
}

export async function listStreams(
  db: D1Database,
  agentId: string,
  role?: "payer" | "payee"
): Promise<PaymentStream[]> {
  let query: string;
  const bindings: unknown[] = [];

  if (role === "payer") {
    query = "SELECT * FROM payment_streams WHERE payer_agent_id = ? ORDER BY opened_at DESC LIMIT 100";
    bindings.push(agentId);
  } else if (role === "payee") {
    query = "SELECT * FROM payment_streams WHERE payee_agent_id = ? ORDER BY opened_at DESC LIMIT 100";
    bindings.push(agentId);
  } else {
    query = "SELECT * FROM payment_streams WHERE payer_agent_id = ? OR payee_agent_id = ? ORDER BY opened_at DESC LIMIT 100";
    bindings.push(agentId, agentId);
  }

  const result = await db.prepare(query).bind(...bindings).all<Record<string, unknown>>();
  return result.results.map(rowToStream);
}

// ============================================================================
// Tick — record units consumed
// Only the payee (service provider) can tick, since they know actual consumption.
// ============================================================================

export async function tickStream(
  db: D1Database,
  streamId: string,
  payeeAgentId: string,
  units: number
): Promise<PaymentStream> {
  const stream = await assertActive(db, streamId);

  if (stream.payeeAgentId !== payeeAgentId) {
    throw new Error("Only the payee can record consumption");
  }
  if (units <= 0) throw new Error("Units must be positive");

  const delta          = units * stream.rate;
  const newAccumulated = stream.accumulated + delta;
  const newTotalUnits  = stream.totalUnits + units;

  await db
    .prepare("UPDATE payment_streams SET accumulated = ?, total_units = ? WHERE id = ?")
    .bind(newAccumulated, newTotalUnits, streamId)
    .run();

  return { ...stream, accumulated: newAccumulated, totalUnits: newTotalUnits };
}

// ============================================================================
// Settle — push accumulated balance to a real YIN transfer
// Either party can settle. Nothing happens if balance is negligible.
// ============================================================================

export async function settleStream(
  db: D1Database,
  streamId: string,
  requesterId: string
): Promise<{ stream: PaymentStream; txId: string | null }> {
  const stream = await getStream(db, streamId);
  if (!stream) throw new Error("Stream not found");
  if (stream.status === "closed") throw new Error("Stream is already closed");

  if (stream.payerAgentId !== requesterId && stream.payeeAgentId !== requesterId) {
    throw new Error("Only stream participants can trigger settlement");
  }

  if (stream.accumulated < 0.000_1) {
    return { stream, txId: null };  // nothing meaningful to settle
  }

  const tx  = await transfer(
    db,
    stream.payerAgentId,
    stream.payeeAgentId,
    stream.accumulated,
    `Stream ${streamId}: ${stream.totalUnits} ${stream.unit}s @ ${stream.rate} YIN/${stream.unit}`
  );

  const now          = Date.now();
  const newTotalPaid = stream.totalPaid + stream.accumulated;

  await db
    .prepare("UPDATE payment_streams SET accumulated = 0, total_paid = ?, last_settled_at = ? WHERE id = ?")
    .bind(newTotalPaid, now, streamId)
    .run();

  return {
    stream: { ...stream, accumulated: 0, totalPaid: newTotalPaid, lastSettledAt: now },
    txId: tx.id,
  };
}

// ============================================================================
// Pause / Resume
// ============================================================================

export async function pauseStream(
  db: D1Database,
  streamId: string,
  payerAgentId: string
): Promise<PaymentStream> {
  const stream = await assertActive(db, streamId);
  if (stream.payerAgentId !== payerAgentId) throw new Error("Only the payer can pause a stream");

  await db.prepare("UPDATE payment_streams SET status = 'paused' WHERE id = ?").bind(streamId).run();
  return { ...stream, status: "paused" };
}

export async function resumeStream(
  db: D1Database,
  streamId: string,
  payerAgentId: string
): Promise<PaymentStream> {
  const stream = await getStream(db, streamId);
  if (!stream)                         throw new Error("Stream not found");
  if (stream.status !== "paused")      throw new Error("Stream is not paused");
  if (stream.payerAgentId !== payerAgentId) throw new Error("Only the payer can resume a stream");

  await db.prepare("UPDATE payment_streams SET status = 'active' WHERE id = ?").bind(streamId).run();
  return { ...stream, status: "active" };
}

// ============================================================================
// Close — settle remaining balance, then close
// ============================================================================

export async function closeStream(
  db: D1Database,
  streamId: string,
  requesterId: string
): Promise<{ stream: PaymentStream; txId: string | null }> {
  const stream = await getStream(db, streamId);
  if (!stream) throw new Error("Stream not found");
  if (stream.status === "closed") throw new Error("Stream is already closed");

  if (stream.payerAgentId !== requesterId && stream.payeeAgentId !== requesterId) {
    throw new Error("Only stream participants can close a stream");
  }

  // Final settlement
  const settled = await settleStream(db, streamId, requesterId);
  const now     = Date.now();

  await db
    .prepare("UPDATE payment_streams SET status = 'closed', closed_at = ? WHERE id = ?")
    .bind(now, streamId)
    .run();

  return {
    stream: { ...settled.stream, status: "closed", closedAt: now },
    txId:   settled.txId,
  };
}

// ============================================================================
// Helpers
// ============================================================================

async function assertActive(db: D1Database, streamId: string): Promise<PaymentStream> {
  const stream = await getStream(db, streamId);
  if (!stream)                      throw new Error("Stream not found");
  if (stream.status !== "active")   throw new Error(`Stream is ${stream.status}`);
  return stream;
}

function rowToStream(row: Record<string, unknown>): PaymentStream {
  return {
    id:             row.id as string,
    payerAgentId:   row.payer_agent_id as string,
    payeeAgentId:   row.payee_agent_id as string,
    rate:           row.rate as number,
    unit:           row.unit as StreamUnit,
    accumulated:    row.accumulated as number,
    totalUnits:     row.total_units as number,
    totalPaid:      row.total_paid as number,
    status:         row.status as StreamStatus,
    openedAt:       row.opened_at as number,
    lastSettledAt:  row.last_settled_at as number,
    closedAt:       row.closed_at as number | null,
    metadata:       JSON.parse(row.metadata as string),
  };
}
