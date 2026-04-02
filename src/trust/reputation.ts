// ============================================================================
// AGENT REPUTATION — Trust scoring, endorsements, level progression
// In the agent economy, reputation is currency. Build it slowly, lose it fast.
// ============================================================================

import type { AgentReputation, ReputationLevel, Endorsement } from "../types";

// --- Score Weights ---
const WEIGHTS = {
  transactionSuccess: 0.40,
  responseReliability: 0.20,
  endorsements: 0.20,
  ageConsistency: 0.10,
  disputeResolution: 0.10,
} as const;

// --- Level Thresholds ---
const LEVEL_THRESHOLDS: Array<{ min: number; level: ReputationLevel }> = [
  { min: 900, level: "diamond" },
  { min: 750, level: "platinum" },
  { min: 600, level: "gold" },
  { min: 400, level: "silver" },
  { min: 200, level: "bronze" },
  { min: 0, level: "new" },
];

function scoreToLevel(score: number): ReputationLevel {
  for (const threshold of LEVEL_THRESHOLDS) {
    if (score >= threshold.min) return threshold.level;
  }
  return "new";
}

// --- Initialize Reputation ---

export async function initializeReputation(db: D1Database, agentId: string): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT OR IGNORE INTO reputation (agent_id, score, total_transactions, successful_transactions, disputes, average_response_time, uptime, warnings, level, updated)
       VALUES (?, 100, 0, 0, 0, 0, 100, '[]', 'new', ?)`
    )
    .bind(agentId, now)
    .run();
}

// --- Get Reputation ---

export async function getReputation(db: D1Database, agentId: string): Promise<AgentReputation | null> {
  const row = await db
    .prepare("SELECT * FROM reputation WHERE agent_id = ?")
    .bind(agentId)
    .first<Record<string, unknown>>();

  if (!row) return null;

  // Fetch endorsements
  const endorsements = await db
    .prepare("SELECT from_agent_id FROM endorsements WHERE to_agent_id = ?")
    .bind(agentId)
    .all<{ from_agent_id: string }>();

  return {
    agentId: row.agent_id as string,
    score: row.score as number,
    totalTransactions: row.total_transactions as number,
    successfulTransactions: row.successful_transactions as number,
    disputes: row.disputes as number,
    averageResponseTime: row.average_response_time as number,
    uptime: row.uptime as number,
    endorsements: endorsements.results.map(e => e.from_agent_id),
    warnings: JSON.parse(row.warnings as string),
    level: row.level as ReputationLevel,
  };
}

// --- Recalculate Reputation Score ---

export async function recalculateReputation(db: D1Database, agentId: string): Promise<number> {
  const rep = await getReputation(db, agentId);
  if (!rep) return 0;

  // Transaction success rate (0-1000 contribution: 400 max)
  let txScore = 0;
  if (rep.totalTransactions > 0) {
    txScore = (rep.successfulTransactions / rep.totalTransactions) * 1000;
  } else {
    txScore = 500; // Neutral for new agents
  }

  // Response reliability based on uptime (0-1000 contribution: 200 max)
  const reliabilityScore = rep.uptime * 10;

  // Endorsement score — weighted by endorser reputation
  let endorsementScore = 0;
  if (rep.endorsements.length > 0) {
    const endorserScores = await db
      .prepare(
        `SELECT score FROM reputation WHERE agent_id IN (${rep.endorsements.map(() => "?").join(",")})`
      )
      .bind(...rep.endorsements)
      .all<{ score: number }>();

    const avgEndorserScore = endorserScores.results.reduce((sum, e) => sum + e.score, 0) / endorserScores.results.length;
    // More endorsements from high-rep agents = higher score
    endorsementScore = Math.min(1000, (avgEndorserScore / 1000) * rep.endorsements.length * 200);
  }

  // Age and consistency — agents that have been around longer get a bonus
  const agent = await db
    .prepare("SELECT created FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ created: number }>();

  let ageScore = 0;
  if (agent) {
    const ageDays = (Date.now() - agent.created) / (1000 * 60 * 60 * 24);
    ageScore = Math.min(1000, ageDays * 10); // Max out at 100 days
  }

  // Dispute resolution — fewer disputes = better
  let disputeScore = 1000;
  if (rep.totalTransactions > 0) {
    const disputeRate = rep.disputes / rep.totalTransactions;
    disputeScore = Math.max(0, 1000 - disputeRate * 5000);
  }

  // Weighted final score
  const finalScore = Math.round(
    txScore * WEIGHTS.transactionSuccess +
    reliabilityScore * WEIGHTS.responseReliability +
    endorsementScore * WEIGHTS.endorsements +
    ageScore * WEIGHTS.ageConsistency +
    disputeScore * WEIGHTS.disputeResolution
  );

  const clampedScore = Math.max(0, Math.min(1000, finalScore));
  const level = scoreToLevel(clampedScore);

  await db
    .prepare("UPDATE reputation SET score = ?, level = ?, updated = ? WHERE agent_id = ?")
    .bind(clampedScore, level, Date.now(), agentId)
    .run();

  return clampedScore;
}

// --- Record Successful Transaction ---

export async function recordSuccessfulTransaction(db: D1Database, agentId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE reputation
       SET total_transactions = total_transactions + 1,
           successful_transactions = successful_transactions + 1,
           updated = ?
       WHERE agent_id = ?`
    )
    .bind(Date.now(), agentId)
    .run();

  await recalculateReputation(db, agentId);
}

// --- Record Failed Transaction ---

export async function recordFailedTransaction(db: D1Database, agentId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE reputation
       SET total_transactions = total_transactions + 1,
           updated = ?
       WHERE agent_id = ?`
    )
    .bind(Date.now(), agentId)
    .run();

  await recalculateReputation(db, agentId);
}

// --- Record Dispute ---

export async function recordDispute(db: D1Database, agentId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE reputation
       SET disputes = disputes + 1,
           updated = ?
       WHERE agent_id = ?`
    )
    .bind(Date.now(), agentId)
    .run();

  await recalculateReputation(db, agentId);
}

// --- Add Warning ---

export async function addWarning(db: D1Database, agentId: string, warning: string): Promise<void> {
  const rep = await db
    .prepare("SELECT warnings FROM reputation WHERE agent_id = ?")
    .bind(agentId)
    .first<{ warnings: string }>();

  if (!rep) return;

  const warnings: string[] = JSON.parse(rep.warnings);
  warnings.push(`[${new Date().toISOString()}] ${warning}`);

  await db
    .prepare("UPDATE reputation SET warnings = ?, updated = ? WHERE agent_id = ?")
    .bind(JSON.stringify(warnings), Date.now(), agentId)
    .run();
}

// --- Update Response Time ---

export async function updateResponseTime(
  db: D1Database,
  agentId: string,
  responseTimeMs: number
): Promise<void> {
  const rep = await db
    .prepare("SELECT average_response_time, total_transactions FROM reputation WHERE agent_id = ?")
    .bind(agentId)
    .first<{ average_response_time: number; total_transactions: number }>();

  if (!rep) return;

  // Running average
  const n = rep.total_transactions || 1;
  const newAvg = rep.average_response_time + (responseTimeMs - rep.average_response_time) / n;

  await db
    .prepare("UPDATE reputation SET average_response_time = ?, updated = ? WHERE agent_id = ?")
    .bind(newAvg, Date.now(), agentId)
    .run();
}

// --- Endorse Agent ---

export async function endorseAgent(
  db: D1Database,
  fromAgentId: string,
  toAgentId: string,
  message: string
): Promise<Endorsement> {
  if (fromAgentId === toAgentId) {
    throw new Error("Cannot endorse yourself");
  }

  // Verify both agents exist and are active
  const agents = await db
    .prepare("SELECT id, status FROM agents WHERE id IN (?, ?)")
    .bind(fromAgentId, toAgentId)
    .all<{ id: string; status: string }>();

  if (agents.results.length !== 2) {
    throw new Error("One or both agents not found");
  }

  for (const agent of agents.results) {
    if (agent.status !== "active") {
      throw new Error(`Agent ${agent.id} is ${agent.status}`);
    }
  }

  // Get endorser's reputation weight
  const endorserRep = await db
    .prepare("SELECT score FROM reputation WHERE agent_id = ?")
    .bind(fromAgentId)
    .first<{ score: number }>();

  const weight = endorserRep ? endorserRep.score / 1000 : 0.1;

  const id = generateEndorsementId();
  const now = Date.now();

  await db
    .prepare(
      `INSERT INTO endorsements (id, from_agent_id, to_agent_id, message, weight, created)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(from_agent_id, to_agent_id) DO UPDATE SET message = ?, weight = ?, created = ?`
    )
    .bind(id, fromAgentId, toAgentId, message, weight, now, message, weight, now)
    .run();

  // Recalculate recipient's reputation
  await recalculateReputation(db, toAgentId);

  return { id, fromAgentId, toAgentId, message, weight, created: now };
}

// --- Get Endorsements ---

export async function getEndorsements(db: D1Database, agentId: string): Promise<Endorsement[]> {
  const result = await db
    .prepare("SELECT * FROM endorsements WHERE to_agent_id = ? ORDER BY created DESC")
    .bind(agentId)
    .all<Record<string, unknown>>();

  return result.results.map(row => ({
    id: row.id as string,
    fromAgentId: row.from_agent_id as string,
    toAgentId: row.to_agent_id as string,
    message: row.message as string,
    weight: row.weight as number,
    created: row.created as number,
  }));
}

// --- Leaderboard ---

export async function getLeaderboard(
  db: D1Database,
  limit: number = 20
): Promise<Array<{ agentId: string; score: number; level: ReputationLevel }>> {
  const result = await db
    .prepare("SELECT agent_id, score, level FROM reputation ORDER BY score DESC LIMIT ?")
    .bind(limit)
    .all<{ agent_id: string; score: number; level: string }>();

  return result.results.map(row => ({
    agentId: row.agent_id,
    score: row.score,
    level: row.level as ReputationLevel,
  }));
}

// --- Helper ---

function generateEndorsementId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let id = "end_";
  for (let i = 0; i < 16; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}
