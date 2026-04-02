// ============================================================================
// AGENT IDENTITY — Registration, verification, Agent Cards
// Every agent in the economy gets a passport. This is the issuing authority.
// ============================================================================

import type { Env, AgentCard, AgentRegistration, AgentUpdate, AgentSecret } from "../types";

// --- ID Generation ---

function generateId(length: number = 21): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let id = "";
  for (let i = 0; i < length; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

function generateApiKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

// --- Cryptographic Key Generation (Ed25519 via Web Crypto API) ---

async function generateKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;

  const publicKeyRaw   = await crypto.subtle.exportKey("raw",   keyPair.publicKey)  as ArrayBuffer;
  const privateKeyPkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey) as ArrayBuffer;

  return {
    publicKey:  bufferToHex(publicKeyRaw),
    privateKey: bufferToHex(privateKeyPkcs8),
  };
}

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashApiKey(apiKey: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(apiKey);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return bufferToHex(hash);
}

// --- Agent Registration ---

export async function registerAgent(
  db: D1Database,
  params: AgentRegistration,
  _env: Env
): Promise<{ card: AgentCard; secret: AgentSecret }> {
  const id = `agent_${generateId()}`;
  const apiKey = `yab_${generateApiKey()}`;
  const keyPair = await generateKeyPair();
  const apiKeyHash = await hashApiKey(apiKey);
  const now = Date.now();

  const card: AgentCard = {
    id,
    name: params.name,
    description: params.description,
    owner: params.owner,
    capabilities: params.capabilities,
    protocols: params.protocols,
    endpoint: params.endpoint,
    publicKey: keyPair.publicKey,
    created: now,
    status: "active",
    metadata: params.metadata ?? {},
  };

  await db
    .prepare(
      `INSERT INTO agents (id, name, description, owner, capabilities, protocols, endpoint, public_key, api_key_hash, status, metadata, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      card.id,
      card.name,
      card.description,
      card.owner,
      JSON.stringify(card.capabilities),
      JSON.stringify(card.protocols),
      card.endpoint,
      card.publicKey,
      apiKeyHash,
      card.status,
      JSON.stringify(card.metadata),
      now,
      now
    )
    .run();

  const secret: AgentSecret = {
    agentId: id,
    apiKey,
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
  };

  return { card, secret };
}

// --- Agent Verification ---

export async function verifyAgentSignature(
  db: D1Database,
  agentId: string,
  message: string,
  signatureHex: string
): Promise<boolean> {
  const agent = await db
    .prepare("SELECT public_key, status FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ public_key: string; status: string }>();

  if (!agent || agent.status !== "active") {
    return false;
  }

  try {
    const publicKeyBytes = hexToBuffer(agent.public_key);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      "Ed25519",
      false,
      ["verify"]
    );

    const encoder = new TextEncoder();
    const messageBytes = encoder.encode(message);
    const signatureBytes = hexToBuffer(signatureHex);

    return await crypto.subtle.verify("Ed25519", publicKey, signatureBytes, messageBytes);
  } catch {
    return false;
  }
}

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes.buffer;
}

// --- Get Agent Card ---

export async function getAgentCard(db: D1Database, agentId: string): Promise<AgentCard | null> {
  const row = await db
    .prepare("SELECT * FROM agents WHERE id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!row) return null;

  return rowToAgentCard(row);
}

// --- Update Agent ---

export async function updateAgent(
  db: D1Database,
  agentId: string,
  updates: AgentUpdate
): Promise<AgentCard | null> {
  const existing = await getAgentCard(db, agentId);
  if (!existing || existing.status === "revoked") return null;

  const now = Date.now();
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.name !== undefined) {
    fields.push("name = ?");
    values.push(updates.name);
  }
  if (updates.description !== undefined) {
    fields.push("description = ?");
    values.push(updates.description);
  }
  if (updates.capabilities !== undefined) {
    fields.push("capabilities = ?");
    values.push(JSON.stringify(updates.capabilities));
  }
  if (updates.protocols !== undefined) {
    fields.push("protocols = ?");
    values.push(JSON.stringify(updates.protocols));
  }
  if (updates.endpoint !== undefined) {
    fields.push("endpoint = ?");
    values.push(updates.endpoint);
  }
  if (updates.metadata !== undefined) {
    fields.push("metadata = ?");
    values.push(JSON.stringify(updates.metadata));
  }

  if (fields.length === 0) return existing;

  fields.push("updated = ?");
  values.push(now);
  values.push(agentId);

  await db
    .prepare(`UPDATE agents SET ${fields.join(", ")} WHERE id = ?`)
    .bind(...values)
    .run();

  return getAgentCard(db, agentId);
}

// --- Revoke Agent ---

export async function revokeAgent(
  db: D1Database,
  agentId: string,
  _reason: string
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE agents SET status = 'revoked', updated = ? WHERE id = ? AND status != 'revoked'")
    .bind(Date.now(), agentId)
    .run();

  return result.meta.changes > 0;
}

// --- Suspend Agent ---

export async function suspendAgent(db: D1Database, agentId: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE agents SET status = 'suspended', updated = ? WHERE id = ? AND status = 'active'")
    .bind(Date.now(), agentId)
    .run();

  return result.meta.changes > 0;
}

// --- Reactivate Agent ---

export async function reactivateAgent(db: D1Database, agentId: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE agents SET status = 'active', updated = ? WHERE id = ? AND status = 'suspended'")
    .bind(Date.now(), agentId)
    .run();

  return result.meta.changes > 0;
}

// --- List Agents ---

export async function listAgents(
  db: D1Database,
  filter?: {
    status?: string;
    owner?: string;
    capability?: string;
    protocol?: string;
    limit?: number;
    offset?: number;
  }
): Promise<AgentCard[]> {
  let query = "SELECT * FROM agents WHERE 1=1";
  const bindings: unknown[] = [];

  if (filter?.status) {
    query += " AND status = ?";
    bindings.push(filter.status);
  }
  if (filter?.owner) {
    query += " AND owner = ?";
    bindings.push(filter.owner);
  }
  if (filter?.capability) {
    query += " AND capabilities LIKE ?";
    bindings.push(`%"${filter.capability}"%`);
  }
  if (filter?.protocol) {
    query += " AND protocols LIKE ?";
    bindings.push(`%"${filter.protocol}"%`);
  }

  query += " ORDER BY created DESC";
  query += ` LIMIT ? OFFSET ?`;
  bindings.push(filter?.limit ?? 50);
  bindings.push(filter?.offset ?? 0);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToAgentCard);
}

// --- Helper: Row to AgentCard ---

function rowToAgentCard(row: Record<string, unknown>): AgentCard {
  return {
    id: row.id as string,
    name: row.name as string,
    description: row.description as string,
    owner: row.owner as string,
    capabilities: JSON.parse(row.capabilities as string),
    protocols: JSON.parse(row.protocols as string),
    endpoint: row.endpoint as string,
    publicKey: row.public_key as string,
    created: row.created as number,
    status: row.status as AgentCard["status"],
    metadata: JSON.parse(row.metadata as string),
  };
}
