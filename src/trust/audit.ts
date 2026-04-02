// ============================================================================
// AUDIT TRAIL — Everything is visible, everything is recorded
// The bank has no secrets. Every action leaves a trace.
// ============================================================================

import type { AuditEntry, AuditCategory } from "../types";

// --- ID Generation ---

function generateAuditId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = "aud_";
  for (let i = 0; i < 20; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

// --- Record Audit Entry ---

export async function recordAudit(
  db: D1Database,
  agentId: string,
  action: string,
  category: AuditCategory,
  details: Record<string, unknown> = {},
  ip: string | null = null
): Promise<AuditEntry> {
  const id = generateAuditId();
  const timestamp = Date.now();

  const entry: AuditEntry = {
    id,
    agentId,
    action,
    category,
    details,
    timestamp,
    ip,
  };

  await db
    .prepare(
      `INSERT INTO audit_log (id, agent_id, action, category, details, timestamp, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, agentId, action, category, JSON.stringify(details), timestamp, ip)
    .run();

  return entry;
}

// --- Get Audit Trail for Agent ---

export async function getAuditTrail(
  db: D1Database,
  agentId: string,
  options?: {
    category?: AuditCategory;
    since?: number;
    until?: number;
    limit?: number;
    offset?: number;
  }
): Promise<AuditEntry[]> {
  let query = "SELECT * FROM audit_log WHERE agent_id = ?";
  const bindings: unknown[] = [agentId];

  if (options?.category) {
    query += " AND category = ?";
    bindings.push(options.category);
  }
  if (options?.since) {
    query += " AND timestamp >= ?";
    bindings.push(options.since);
  }
  if (options?.until) {
    query += " AND timestamp <= ?";
    bindings.push(options.until);
  }

  query += " ORDER BY timestamp DESC";
  query += ` LIMIT ? OFFSET ?`;
  bindings.push(options?.limit ?? 50);
  bindings.push(options?.offset ?? 0);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToAuditEntry);
}

// --- Get Audit Entry by ID ---

export async function getAuditEntry(db: D1Database, auditId: string): Promise<AuditEntry | null> {
  const row = await db
    .prepare("SELECT * FROM audit_log WHERE id = ?")
    .bind(auditId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToAuditEntry(row);
}

// --- Search Audit Log ---

export async function searchAuditLog(
  db: D1Database,
  options: {
    action?: string;
    category?: AuditCategory;
    since?: number;
    until?: number;
    limit?: number;
    offset?: number;
  }
): Promise<AuditEntry[]> {
  let query = "SELECT * FROM audit_log WHERE 1=1";
  const bindings: unknown[] = [];

  if (options.action) {
    query += " AND action LIKE ?";
    bindings.push(`%${options.action}%`);
  }
  if (options.category) {
    query += " AND category = ?";
    bindings.push(options.category);
  }
  if (options.since) {
    query += " AND timestamp >= ?";
    bindings.push(options.since);
  }
  if (options.until) {
    query += " AND timestamp <= ?";
    bindings.push(options.until);
  }

  query += " ORDER BY timestamp DESC";
  query += ` LIMIT ? OFFSET ?`;
  bindings.push(options.limit ?? 50);
  bindings.push(options.offset ?? 0);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToAuditEntry);
}

// --- Audit Summary ---

export async function getAuditSummary(
  db: D1Database,
  agentId: string
): Promise<{
  totalEntries: number;
  byCategory: Record<string, number>;
  recentActions: string[];
}> {
  const total = await db
    .prepare("SELECT COUNT(*) as count FROM audit_log WHERE agent_id = ?")
    .bind(agentId)
    .first<{ count: number }>();

  const byCategory = await db
    .prepare(
      "SELECT category, COUNT(*) as count FROM audit_log WHERE agent_id = ? GROUP BY category"
    )
    .bind(agentId)
    .all<{ category: string; count: number }>();

  const recent = await db
    .prepare(
      "SELECT action FROM audit_log WHERE agent_id = ? ORDER BY timestamp DESC LIMIT 10"
    )
    .bind(agentId)
    .all<{ action: string }>();

  const categoryCounts: Record<string, number> = {};
  for (const row of byCategory.results) {
    categoryCounts[row.category] = row.count;
  }

  return {
    totalEntries: total?.count ?? 0,
    byCategory: categoryCounts,
    recentActions: recent.results.map(r => r.action),
  };
}

// --- Convenience Audit Functions ---

export async function auditIdentity(
  db: D1Database,
  agentId: string,
  action: string,
  details: Record<string, unknown> = {},
  ip: string | null = null
): Promise<void> {
  await recordAudit(db, agentId, action, "identity", details, ip);
}

export async function auditWallet(
  db: D1Database,
  agentId: string,
  action: string,
  details: Record<string, unknown> = {},
  ip: string | null = null
): Promise<void> {
  await recordAudit(db, agentId, action, "wallet", details, ip);
}

export async function auditTransaction(
  db: D1Database,
  agentId: string,
  action: string,
  details: Record<string, unknown> = {},
  ip: string | null = null
): Promise<void> {
  await recordAudit(db, agentId, action, "transaction", details, ip);
}

export async function auditSecurity(
  db: D1Database,
  agentId: string,
  action: string,
  details: Record<string, unknown> = {},
  ip: string | null = null
): Promise<void> {
  await recordAudit(db, agentId, action, "security", details, ip);
}

// --- Helper ---

function rowToAuditEntry(row: Record<string, unknown>): AuditEntry {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    action: row.action as string,
    category: row.category as AuditCategory,
    details: JSON.parse(row.details as string),
    timestamp: row.timestamp as number,
    ip: (row.ip as string) ?? null,
  };
}
