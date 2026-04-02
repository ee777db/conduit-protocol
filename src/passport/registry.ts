// ============================================================================
// AGENT REGISTRY — Discovery, search, capability index
// Like DNS for agents. Find who can do what.
// ============================================================================

import type { Env, AgentCard } from "../types";
import { listAgents, getAgentCard } from "./identity";

// --- Search Agents by Capability ---

export async function searchByCapability(
  db: D1Database,
  capability: string,
  limit: number = 20
): Promise<AgentCard[]> {
  return listAgents(db, { capability, status: "active", limit });
}

// --- Search Agents by Protocol ---

export async function searchByProtocol(
  db: D1Database,
  protocol: string,
  limit: number = 20
): Promise<AgentCard[]> {
  return listAgents(db, { protocol, status: "active", limit });
}

// --- Search Agents by Query (name or description) ---

export async function searchAgents(
  db: D1Database,
  query: string,
  limit: number = 20,
  offset: number = 0
): Promise<AgentCard[]> {
  const result = await db
    .prepare(
      `SELECT * FROM agents
       WHERE status = 'active'
       AND (name LIKE ? OR description LIKE ?)
       ORDER BY created DESC
       LIMIT ? OFFSET ?`
    )
    .bind(`%${query}%`, `%${query}%`, limit, offset)
    .all<Record<string, unknown>>();

  return result.results.map(rowToAgentCard);
}

// --- List All Capabilities ---

export async function listCapabilities(db: D1Database): Promise<string[]> {
  const result = await db
    .prepare("SELECT capabilities FROM agents WHERE status = 'active'")
    .all<{ capabilities: string }>();

  const capabilitySet = new Set<string>();
  for (const row of result.results) {
    const caps: string[] = JSON.parse(row.capabilities);
    for (const cap of caps) {
      capabilitySet.add(cap);
    }
  }

  return Array.from(capabilitySet).sort();
}

// --- List All Protocols ---

export async function listProtocols(db: D1Database): Promise<string[]> {
  const result = await db
    .prepare("SELECT protocols FROM agents WHERE status = 'active'")
    .all<{ protocols: string }>();

  const protocolSet = new Set<string>();
  for (const row of result.results) {
    const protos: string[] = JSON.parse(row.protocols);
    for (const proto of protos) {
      protocolSet.add(proto);
    }
  }

  return Array.from(protocolSet).sort();
}

// --- Health Check ---

export async function checkAgentHealth(
  db: D1Database,
  agentId: string
): Promise<{ alive: boolean; latency: number | null; error?: string }> {
  const card = await getAgentCard(db, agentId);
  if (!card) {
    return { alive: false, latency: null, error: "Agent not found" };
  }

  if (card.status !== "active") {
    return { alive: false, latency: null, error: `Agent is ${card.status}` };
  }

  if (!card.endpoint) {
    return { alive: false, latency: null, error: "No endpoint configured" };
  }

  try {
    const start = Date.now();
    const response = await fetch(card.endpoint, {
      method: "HEAD",
      signal: AbortSignal.timeout(10000),
    });
    const latency = Date.now() - start;

    return {
      alive: response.ok,
      latency,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      alive: false,
      latency: null,
      error: err instanceof Error ? err.message : "Connection failed",
    };
  }
}

// --- Get Bank's Agent Card (for .well-known/agent.json) ---

export function getBankAgentCard(env: Env): Record<string, unknown> {
  return {
    name: env.BANK_NAME,
    description: "The central bank of the AI agent economy. Provides identity, wallet, trust, and settlement services for autonomous agents.",
    url: "https://agent-bank.yindong.ai",
    version: "1.0.0",
    capabilities: [
      "agent.register",
      "agent.verify",
      "wallet.create",
      "wallet.transfer",
      "reputation.query",
      "settlement.escrow",
      "credit.line",
      "audit.trail",
    ],
    protocols: ["a2a", "mcp", "http"],
    authentication: {
      schemes: [
        {
          scheme: "apiKey",
          header: "X-Agent-Key",
          description: "API key issued on agent registration",
        },
        {
          scheme: "ed25519",
          headers: ["X-Agent-Id", "X-Agent-Timestamp", "X-Agent-Nonce", "X-Agent-Signature"],
          description: "Ed25519 signed requests for high-security operations",
        },
      ],
    },
    endpoints: {
      agents: "/api/agents",
      wallets: "/api/wallets",
      transfer: "/api/transfer",
      reputation: "/api/reputation",
      registry: "/api/registry",
      a2a: "/a2a",
      mcp: "/mcp",
    },
  };
}

// --- Registry Statistics ---

export async function getRegistryStats(
  db: D1Database
): Promise<{
  totalAgents: number;
  activeAgents: number;
  suspendedAgents: number;
  revokedAgents: number;
  totalCapabilities: number;
  totalProtocols: number;
}> {
  const counts = await db
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
         SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended,
         SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) as revoked
       FROM agents`
    )
    .first<{ total: number; active: number; suspended: number; revoked: number }>();

  const capabilities = await listCapabilities(db);
  const protocols = await listProtocols(db);

  return {
    totalAgents: counts?.total ?? 0,
    activeAgents: counts?.active ?? 0,
    suspendedAgents: counts?.suspended ?? 0,
    revokedAgents: counts?.revoked ?? 0,
    totalCapabilities: capabilities.length,
    totalProtocols: protocols.length,
  };
}

// --- Helper ---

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
