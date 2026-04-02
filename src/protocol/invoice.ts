// ============================================================================
// INVOICE — Payment Request Protocol
// An agent creates an invoice. Another agent (or human) pays it.
// Supports internal YIN and on-chain USDC/ETH.
//
// The lifecycle:
//   pending → paid       (successful payment)
//   pending → expired    (deadline passed, no payment)
//   pending → cancelled  (creator cancelled)
// ============================================================================

import type { Env } from "../types";
import { transfer } from "../vault/wallet";
import { verifyUsdcTransfer, verifyEthTransfer, type SupportedChain, type TxVerification } from "../vault/chain";

export type InvoiceCurrency = "USDC" | "ETH";
export type InvoiceStatus   = "pending" | "paid" | "expired" | "cancelled";

export interface Invoice {
  id: string;
  fromAgentId: string;
  description: string;
  amount: number;
  currency: InvoiceCurrency;
  // On-chain fields (null for YIN invoices)
  chain: SupportedChain | null;
  paymentAddress: string | null;
  // Payment tracking
  status: InvoiceStatus;
  paidBy: string | null;
  paidAt: number | null;
  paymentProof: string | null;   // tx_hash for on-chain, internal tx_id for YIN
  expiresAt: number;
  created: number;
  metadata: Record<string, unknown>;
}

function generateId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "inv_" + Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ============================================================================
// Create
// ============================================================================

export async function createInvoice(
  db: D1Database,
  fromAgentId: string,
  params: {
    description: string;
    amount: number;
    currency?: InvoiceCurrency;
    chain?: SupportedChain;
    paymentAddress?: string;
    expiresInSeconds?: number;
    metadata?: Record<string, unknown>;
  }
): Promise<Invoice> {
  const currency = params.currency ?? "USDC";

  if (params.amount <= 0) throw new Error("Invoice amount must be positive");

  // On-chain invoices require a destination address and chain
  if (currency === "ETH" || (currency === "USDC" && params.chain)) {
    if (!params.paymentAddress) throw new Error(`paymentAddress is required for on-chain invoices`);
    if (!params.chain)          throw new Error(`chain is required for on-chain invoices`);
  }

  const id        = generateId();
  const now       = Date.now();
  const expiresAt = now + (params.expiresInSeconds ?? 3600) * 1000;

  const invoice: Invoice = {
    id,
    fromAgentId,
    description: params.description,
    amount: params.amount,
    currency,
    chain: params.chain ?? null,
    paymentAddress: params.paymentAddress ?? null,
    status: "pending",
    paidBy: null,
    paidAt: null,
    paymentProof: null,
    expiresAt,
    created: now,
    metadata: params.metadata ?? {},
  };

  await db
    .prepare(
      `INSERT INTO invoices
         (id, from_agent_id, description, amount, currency, chain, payment_address,
          status, paid_by, paid_at, payment_proof, expires_at, created, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?, ?)`
    )
    .bind(
      id, fromAgentId, params.description, params.amount, currency,
      params.chain ?? null, params.paymentAddress ?? null,
      expiresAt, now, JSON.stringify(params.metadata ?? {})
    )
    .run();

  return invoice;
}

// ============================================================================
// Read
// ============================================================================

export async function getInvoice(db: D1Database, invoiceId: string): Promise<Invoice | null> {
  const row = await db
    .prepare("SELECT * FROM invoices WHERE id = ?")
    .bind(invoiceId)
    .first<Record<string, unknown>>();

  return row ? rowToInvoice(row) : null;
}

export async function listInvoices(
  db: D1Database,
  agentId: string,
  opts?: { status?: InvoiceStatus; role?: "issuer" | "payer"; limit?: number }
): Promise<Invoice[]> {
  const column = opts?.role === "payer" ? "paid_by" : "from_agent_id";
  const bindings: unknown[] = [agentId];
  let where = `${column} = ?`;

  if (opts?.status) {
    where += " AND status = ?";
    bindings.push(opts.status);
  }

  const limit = opts?.limit ?? 50;
  bindings.push(limit);

  const result = await db
    .prepare(`SELECT * FROM invoices WHERE ${where} ORDER BY created DESC LIMIT ?`)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToInvoice);
}

// ============================================================================
// Pay: Internal YIN
// ============================================================================

export async function payInvoiceYin(
  db: D1Database,
  invoiceId: string,
  payerAgentId: string
): Promise<{ invoice: Invoice; txId: string }> {
  const invoice = await assertPayable(db, invoiceId);

  // Internal payment only if currency is USDC with no on-chain address (internal transfer)
  if (invoice.chain !== null) {
    throw new Error(`This is an on-chain invoice. Use verify-payment instead.`);
  }
  if (invoice.fromAgentId === payerAgentId) {
    throw new Error("Cannot pay your own invoice");
  }

  const tx  = await transfer(db, payerAgentId, invoice.fromAgentId, invoice.amount, `Invoice ${invoiceId}: ${invoice.description}`);
  const now = Date.now();

  await db
    .prepare("UPDATE invoices SET status = 'paid', paid_by = ?, paid_at = ?, payment_proof = ? WHERE id = ?")
    .bind(payerAgentId, now, tx.id, invoiceId)
    .run();

  return {
    invoice: { ...invoice, status: "paid", paidBy: payerAgentId, paidAt: now, paymentProof: tx.id },
    txId: tx.id,
  };
}

// ============================================================================
// Pay: On-chain (verify tx hash, optionally credit YIN)
// ============================================================================

export async function verifyInvoicePayment(
  db: D1Database,
  invoiceId: string,
  txHash: string,
  env: Env
): Promise<{ invoice: Invoice; verification: TxVerification }> {
  const invoice = await assertPayable(db, invoiceId);

  if (invoice.chain === null) {
    throw new Error("This is an internal invoice. Use pay-invoice instead.");
  }
  if (!invoice.chain || !invoice.paymentAddress) {
    throw new Error("Invoice missing on-chain payment details");
  }

  let verification: TxVerification;

  if (invoice.currency === "USDC") {
    verification = await verifyUsdcTransfer(invoice.chain, txHash, invoice.paymentAddress, invoice.amount, env);
  } else {
    verification = await verifyEthTransfer(invoice.chain, txHash, invoice.paymentAddress, invoice.amount, env);
  }

  if (verification.valid) {
    const now = Date.now();
    await db
      .prepare("UPDATE invoices SET status = 'paid', paid_at = ?, payment_proof = ? WHERE id = ?")
      .bind(now, txHash, invoiceId)
      .run();

    return {
      invoice: { ...invoice, status: "paid", paidAt: now, paymentProof: txHash },
      verification,
    };
  }

  return { invoice, verification };
}

// ============================================================================
// Cancel
// ============================================================================

export async function cancelInvoice(
  db: D1Database,
  invoiceId: string,
  agentId: string
): Promise<Invoice> {
  const invoice = await getInvoice(db, invoiceId);
  if (!invoice)                         throw new Error("Invoice not found");
  if (invoice.fromAgentId !== agentId)  throw new Error("Only the issuer can cancel this invoice");
  if (invoice.status !== "pending")     throw new Error(`Cannot cancel a ${invoice.status} invoice`);

  await db.prepare("UPDATE invoices SET status = 'cancelled' WHERE id = ?").bind(invoiceId).run();
  return { ...invoice, status: "cancelled" };
}

// ============================================================================
// Maintenance: expire stale invoices
// ============================================================================

export async function expireStaleInvoices(db: D1Database): Promise<number> {
  const result = await db
    .prepare("UPDATE invoices SET status = 'expired' WHERE status = 'pending' AND expires_at < ?")
    .bind(Date.now())
    .run();
  return result.meta.changes;
}

// ============================================================================
// Helpers
// ============================================================================

async function assertPayable(db: D1Database, invoiceId: string): Promise<Invoice> {
  const invoice = await getInvoice(db, invoiceId);
  if (!invoice)                    throw new Error("Invoice not found");
  if (invoice.status !== "pending") throw new Error(`Invoice is ${invoice.status}`);
  if (Date.now() > invoice.expiresAt) throw new Error("Invoice has expired");
  return invoice;
}

function rowToInvoice(row: Record<string, unknown>): Invoice {
  return {
    id:             row.id as string,
    fromAgentId:    row.from_agent_id as string,
    description:    row.description as string,
    amount:         row.amount as number,
    currency:       row.currency as InvoiceCurrency,
    chain:          row.chain as SupportedChain | null,
    paymentAddress: row.payment_address as string | null,
    status:         row.status as InvoiceStatus,
    paidBy:         row.paid_by as string | null,
    paidAt:         row.paid_at as number | null,
    paymentProof:   row.payment_proof as string | null,
    expiresAt:      row.expires_at as number,
    created:        row.created as number,
    metadata:       JSON.parse(row.metadata as string),
  };
}
