// ============================================================================
// AGENT-TO-AGENT PROTOCOL — Task delegation between autonomous agents
// Compatible with Google's A2A protocol concepts.
// Agents discover, negotiate, delegate, and settle.
// ============================================================================

import type { Env, AgentCard, A2ATask, A2ATaskStatus } from "../types";
import { getAgentCard } from "../passport/identity";
import { searchByCapability } from "../passport/registry";

// --- ID Generation ---

function generateTaskId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = "task_";
  for (let i = 0; i < 20; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

// --- Bank Agent Card (A2A Standard) ---

export function createBankAgentCard(env: Env): Record<string, unknown> {
  return {
    name: env.BANK_NAME,
    description:
      "The central bank of the AI agent economy. Provides identity, wallet, trust, and settlement services for autonomous agents.",
    url: "https://agent-bank.yindong.ai",
    version: "1.0.0",
    provider: {
      organization: "Yindong",
      url: "https://yindong.ai",
    },
    capabilities: [
      {
        id: "agent.register",
        name: "Agent Registration",
        description: "Register a new agent identity with cryptographic keys",
      },
      {
        id: "agent.verify",
        name: "Agent Verification",
        description: "Verify agent identity via Ed25519 signatures",
      },
      {
        id: "wallet.create",
        name: "Wallet Creation",
        description: "Create a YIN currency wallet for an agent",
      },
      {
        id: "wallet.transfer",
        name: "Fund Transfer",
        description: "Transfer YIN between agent wallets",
      },
      {
        id: "reputation.query",
        name: "Reputation Query",
        description: "Query agent reputation scores and endorsements",
      },
      {
        id: "settlement.escrow",
        name: "Escrow Settlement",
        description: "Create and manage escrow-based settlements between agents",
      },
      {
        id: "credit.line",
        name: "Credit Line",
        description: "Apply for and manage credit lines based on reputation",
      },
      {
        id: "audit.trail",
        name: "Audit Trail",
        description: "Full audit trail of all agent actions",
      },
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
          headers: [
            "X-Agent-Id",
            "X-Agent-Timestamp",
            "X-Agent-Nonce",
            "X-Agent-Signature",
          ],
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
      wellKnown: "/.well-known/agent.json",
    },
  };
}

// --- Discover Agents by Capability ---

export async function discoverAgents(
  db: D1Database,
  query: string,
  limit: number = 20
): Promise<AgentCard[]> {
  return searchByCapability(db, query, limit);
}

// --- Negotiate Capabilities ---

export async function negotiateCapabilities(
  db: D1Database,
  agentId: string,
  requiredCapabilities: string[]
): Promise<{
  agentId: string;
  matched: string[];
  missing: string[];
  compatible: boolean;
}> {
  const card = await getAgentCard(db, agentId);
  if (!card) {
    return {
      agentId,
      matched: [],
      missing: requiredCapabilities,
      compatible: false,
    };
  }

  if (card.status !== "active") {
    return {
      agentId,
      matched: [],
      missing: requiredCapabilities,
      compatible: false,
    };
  }

  const matched: string[] = [];
  const missing: string[] = [];

  for (const cap of requiredCapabilities) {
    if (card.capabilities.includes(cap)) {
      matched.push(cap);
    } else {
      missing.push(cap);
    }
  }

  return {
    agentId,
    matched,
    missing,
    compatible: missing.length === 0,
  };
}

// --- Create Task ---

export async function createTask(
  db: D1Database,
  fromAgentId: string,
  toAgentId: string,
  task: { capability: string; input: Record<string, unknown> }
): Promise<A2ATask> {
  // Verify both agents exist and are active
  const fromAgent = await getAgentCard(db, fromAgentId);
  if (!fromAgent || fromAgent.status !== "active") {
    throw new Error("Source agent not found or inactive");
  }

  const toAgent = await getAgentCard(db, toAgentId);
  if (!toAgent || toAgent.status !== "active") {
    throw new Error("Target agent not found or inactive");
  }

  // Verify target agent has the required capability
  if (!toAgent.capabilities.includes(task.capability)) {
    throw new Error(
      `Target agent does not have capability: ${task.capability}`
    );
  }

  const id = generateTaskId();
  const now = Date.now();

  const a2aTask: A2ATask = {
    id,
    fromAgentId,
    toAgentId,
    capability: task.capability,
    input: task.input,
    status: "pending",
    output: null,
    created: now,
    updatedAt: now,
    completedAt: null,
  };

  await db
    .prepare(
      `INSERT INTO a2a_tasks (id, from_agent_id, to_agent_id, capability, input, status, output, created, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`
    )
    .bind(
      id,
      fromAgentId,
      toAgentId,
      task.capability,
      JSON.stringify(task.input),
      now,
      now
    )
    .run();

  return a2aTask;
}

// --- Get Task Status ---

export async function getTaskStatus(
  db: D1Database,
  taskId: string
): Promise<A2ATask | null> {
  const row = await db
    .prepare("SELECT * FROM a2a_tasks WHERE id = ?")
    .bind(taskId)
    .first<Record<string, unknown>>();

  if (!row) return null;
  return rowToTask(row);
}

// --- Update Task Status ---

export async function updateTaskStatus(
  db: D1Database,
  taskId: string,
  agentId: string,
  status: A2ATaskStatus,
  output?: Record<string, unknown>
): Promise<A2ATask | null> {
  const task = await getTaskStatus(db, taskId);
  if (!task) {
    throw new Error("Task not found");
  }

  // Only the target agent can update task status
  if (task.toAgentId !== agentId) {
    throw new Error("Only the assigned agent can update task status");
  }

  // Validate state transitions
  const validTransitions: Record<string, A2ATaskStatus[]> = {
    pending: ["accepted", "cancelled"],
    accepted: ["in_progress", "cancelled"],
    in_progress: ["completed", "failed", "cancelled"],
  };

  const allowed = validTransitions[task.status];
  if (!allowed || !allowed.includes(status)) {
    throw new Error(
      `Invalid status transition: ${task.status} -> ${status}`
    );
  }

  const now = Date.now();
  const isTerminal = ["completed", "failed", "cancelled"].includes(status);

  await db
    .prepare(
      `UPDATE a2a_tasks
       SET status = ?, output = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`
    )
    .bind(
      status,
      output ? JSON.stringify(output) : task.output ? JSON.stringify(task.output) : null,
      now,
      isTerminal ? now : null,
      taskId
    )
    .run();

  return {
    ...task,
    status,
    output: output ?? task.output,
    updatedAt: now,
    completedAt: isTerminal ? now : null,
  };
}

// --- List Tasks for Agent ---

export async function listTasks(
  db: D1Database,
  agentId: string,
  direction: "sent" | "received" | "all" = "all",
  status?: A2ATaskStatus,
  limit: number = 50
): Promise<A2ATask[]> {
  let query: string;
  const bindings: unknown[] = [];

  if (direction === "sent") {
    query = "SELECT * FROM a2a_tasks WHERE from_agent_id = ?";
    bindings.push(agentId);
  } else if (direction === "received") {
    query = "SELECT * FROM a2a_tasks WHERE to_agent_id = ?";
    bindings.push(agentId);
  } else {
    query =
      "SELECT * FROM a2a_tasks WHERE from_agent_id = ? OR to_agent_id = ?";
    bindings.push(agentId, agentId);
  }

  if (status) {
    query += " AND status = ?";
    bindings.push(status);
  }

  query += " ORDER BY created DESC LIMIT ?";
  bindings.push(limit);

  const result = await db
    .prepare(query)
    .bind(...bindings)
    .all<Record<string, unknown>>();

  return result.results.map(rowToTask);
}

// --- Helper ---

function rowToTask(row: Record<string, unknown>): A2ATask {
  return {
    id: row.id as string,
    fromAgentId: row.from_agent_id as string,
    toAgentId: row.to_agent_id as string,
    capability: row.capability as string,
    input: JSON.parse(row.input as string),
    status: row.status as A2ATaskStatus,
    output: row.output ? JSON.parse(row.output as string) : null,
    created: row.created as number,
    updatedAt: row.updated_at as number,
    completedAt: (row.completed_at as number) ?? null,
  };
}
