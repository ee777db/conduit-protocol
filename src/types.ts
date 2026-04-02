// ============================================================================
// AGENT CENTRAL BANK — TYPE DEFINITIONS
// The canonical types for the agent economy's financial infrastructure.
// ============================================================================

// --- Environment Bindings ---

export interface Env {
  DB: D1Database;
  BANK_NAME: string;
  DEFAULT_DAILY_LIMIT: string;
  DEFAULT_PER_TX_LIMIT: string;
  INITIAL_BALANCE: string;
  BANK_PRIVATE_KEY?: string;
  BANK_PUBLIC_KEY?: string;
  // On-chain RPC endpoints (optional — only needed for crypto gateway features)
  ETH_RPC_URL?: string;
  POLYGON_RPC_URL?: string;
  BASE_RPC_URL?: string;
  ARBITRUM_RPC_URL?: string;
  // Bank's own deposit address (agents send USDC/ETH here to top up YIN)
  BANK_DEPOSIT_ADDRESS?: string;
}

// --- Agent Identity ---

export interface AgentCard {
  id: string;
  name: string;
  description: string;
  owner: string;
  capabilities: string[];
  protocols: string[];
  endpoint: string;
  publicKey: string;
  created: number;
  status: AgentStatus;
  metadata: Record<string, unknown>;
}

export type AgentStatus = "active" | "suspended" | "revoked";

export interface AgentRegistration {
  name: string;
  description: string;
  owner: string;
  capabilities: string[];
  protocols: string[];
  endpoint: string;
  metadata?: Record<string, unknown>;
}

export interface AgentUpdate {
  name?: string;
  description?: string;
  capabilities?: string[];
  protocols?: string[];
  endpoint?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentSecret {
  agentId: string;
  apiKey: string;
  privateKey: string;
  publicKey: string;
}

// --- Agent Wallet ---

export interface AgentWallet {
  agentId: string;
  balance: number;
  currency: "USDC";
  dailyLimit: number;
  perTransactionLimit: number;
  totalSpent: number;
  totalReceived: number;
  frozen: boolean;
  created: number;
}

// --- Transactions ---

export interface Transaction {
  id: string;
  type: TransactionType;
  from: string;
  to: string;
  amount: number;
  memo: string;
  timestamp: number;
  balanceAfter: number;
  hash: string;
  prevHash: string;
}

export type TransactionType = "deposit" | "withdrawal" | "transfer" | "fee" | "reward" | "escrow_hold" | "escrow_release" | "escrow_refund";

export interface TransactionFilter {
  type?: TransactionType;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

// --- Spending Limits ---

export interface SpendingLimits {
  agentId: string;
  dailyLimit: number;
  perTransactionLimit: number;
  approvalThreshold: number;
  cooldownMs: number;
  lastLargeTransaction: number;
  whitelist: string[];
  blacklist: string[];
}

// --- Settlement & Escrow ---

export interface Escrow {
  id: string;
  buyerAgentId: string;
  sellerAgentId: string;
  amount: number;
  description: string;
  status: EscrowStatus;
  created: number;
  expiresAt: number;
  completedAt: number | null;
  transactionId: string | null;
}

export type EscrowStatus = "held" | "released" | "refunded" | "expired" | "disputed";

// --- Reputation ---

export interface AgentReputation {
  agentId: string;
  score: number;
  totalTransactions: number;
  successfulTransactions: number;
  disputes: number;
  averageResponseTime: number;
  uptime: number;
  endorsements: string[];
  warnings: string[];
  level: ReputationLevel;
}

export type ReputationLevel = "new" | "bronze" | "silver" | "gold" | "platinum" | "diamond";

export interface Endorsement {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  message: string;
  weight: number;
  created: number;
}

// --- Credit ---

export interface CreditLine {
  agentId: string;
  creditLimit: number;
  used: number;
  available: number;
  interestRate: number;
  status: CreditStatus;
  created: number;
  lastReviewedAt: number;
}

export type CreditStatus = "active" | "frozen" | "defaulted" | "closed";

// --- Audit ---

export interface AuditEntry {
  id: string;
  agentId: string;
  action: string;
  category: AuditCategory;
  details: Record<string, unknown>;
  timestamp: number;
  ip: string | null;
}

export type AuditCategory = "identity" | "wallet" | "transaction" | "reputation" | "credit" | "settlement" | "security";

// --- Disputes ---

export interface Dispute {
  id: string;
  escrowId: string;
  filedBy: string;
  against: string;
  reason: string;
  status: DisputeStatus;
  resolution: string | null;
  created: number;
  resolvedAt: number | null;
}

export type DisputeStatus = "open" | "investigating" | "resolved_buyer" | "resolved_seller" | "dismissed";

// --- Authentication ---

export interface AuthenticatedRequest {
  agentId: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface AuthVerification {
  valid: boolean;
  agentId: string | null;
  error?: string;
}

// --- A2A Protocol ---

export interface A2ATask {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  capability: string;
  input: Record<string, unknown>;
  status: A2ATaskStatus;
  output: Record<string, unknown> | null;
  created: number;
  updatedAt: number;
  completedAt: number | null;
}

export type A2ATaskStatus = "pending" | "accepted" | "in_progress" | "completed" | "failed" | "cancelled";

// --- MCP ---

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MCPToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

// --- Webhook ---

export interface WebhookSubscription {
  id: string;
  agentId: string;
  event: WebhookEvent;
  url: string;
  secret: string;
  active: boolean;
  created: number;
}

export type WebhookEvent =
  | "transaction.received"
  | "transaction.sent"
  | "wallet.frozen"
  | "reputation.changed"
  | "endorsement.received"
  | "escrow.created"
  | "escrow.released"
  | "escrow.disputed"
  | "credit.approved"
  | "credit.defaulted"
  | "task.received"
  | "task.completed"
  | "invoice.paid"
  | "invoice.expired"
  | "stream.settled"
  | "stream.closed"
  | "channel.closed";

// --- API Responses ---

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  timestamp: number;
}

export function success<T>(data: T): ApiResponse<T> {
  return { ok: true, data, timestamp: Date.now() };
}

export function failure(error: string): ApiResponse {
  return { ok: false, error, timestamp: Date.now() };
}
