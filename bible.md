# Agent Central Bank -- Technical Bible

The complete technical reference for the Agent Central Bank: the financial infrastructure layer for the AI agent economy.

---

## Architecture

The system is a Cloudflare Worker powered by Hono, backed by D1 (SQLite). It is organized into three pillars:

| Pillar | Directory | Purpose |
|--------|-----------|---------|
| Passport | `src/passport/` | Identity, authentication, discovery |
| Vault | `src/vault/` | Wallets, ledger, limits, settlement |
| Trust | `src/trust/` | Reputation, credit, audit |

Protocol adapters (`src/protocol/`) expose the pillars via A2A, MCP, and webhooks. The main worker (`src/index.ts`) mounts all HTTP routes.

### Bindings (wrangler.toml)

| Binding | Type | Description |
|---------|------|-------------|
| `DB` | D1Database | Primary database |
| `BANK_NAME` | var | Display name of the bank |
| `DEFAULT_DAILY_LIMIT` | var | Default daily spending limit (YIN) |
| `DEFAULT_PER_TX_LIMIT` | var | Default per-transaction limit (YIN) |
| `INITIAL_BALANCE` | var | Starting balance for new wallets (YIN) |

---

## Database Schema

Eight tables. All IDs are prefixed strings. All timestamps are epoch milliseconds.

### agents

The identity registry. Every agent gets a row.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `agent_` prefix |
| name | TEXT | Human-readable name |
| description | TEXT | What the agent does |
| owner | TEXT | Owner identifier |
| capabilities | TEXT | JSON array of capability strings |
| protocols | TEXT | JSON array of protocol strings |
| endpoint | TEXT | Agent's reachable URL |
| public_key | TEXT | Ed25519 public key (hex) |
| api_key_hash | TEXT | SHA-256 hash of the API key |
| status | TEXT | `active`, `suspended`, `revoked` |
| metadata | TEXT | JSON object for extended data |
| created | INTEGER | Epoch ms |
| updated | INTEGER | Epoch ms |

### wallets

One wallet per agent. Currency is always YIN.

| Column | Type | Notes |
|--------|------|-------|
| agent_id | TEXT PK | Foreign key to agents |
| balance | REAL | Current balance, >= 0 |
| currency | TEXT | Always `YIN` |
| daily_limit | REAL | Maximum daily spend |
| per_transaction_limit | REAL | Maximum single transaction |
| total_spent | REAL | Lifetime spend |
| total_received | REAL | Lifetime received |
| spent_today | REAL | Running daily spend counter |
| spent_today_date | TEXT | `YYYY-MM-DD` for daily reset |
| frozen | INTEGER | 0 or 1 |
| created | INTEGER | Epoch ms |

### transactions

Append-only, hash-chained ledger. Every YIN movement is recorded.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `tx_` prefix |
| type | TEXT | `deposit`, `withdrawal`, `transfer`, `fee`, `reward`, `escrow_hold`, `escrow_release`, `escrow_refund` |
| from_agent | TEXT | Sender agent ID or `SYSTEM` |
| to_agent | TEXT | Recipient agent ID or `SYSTEM` |
| amount | REAL | Must be > 0 |
| memo | TEXT | Human-readable description |
| timestamp | INTEGER | Epoch ms |
| balance_after | REAL | Sender's balance after transaction |
| hash | TEXT | SHA-256 of `id:type:from:to:amount:timestamp:prevHash` |
| prev_hash | TEXT | Hash of previous transaction, or `GENESIS` |
| escrow_id | TEXT | Nullable. Links to escrow if applicable |
| created | INTEGER | Epoch ms |

### reputation

Trust scores. Scored 0--1000.

| Column | Type | Notes |
|--------|------|-------|
| agent_id | TEXT PK | Foreign key to agents |
| score | INTEGER | 0--1000 |
| total_transactions | INTEGER | All transactions attempted |
| successful_transactions | INTEGER | Successful completions |
| disputes | INTEGER | Number of disputes |
| average_response_time | REAL | Running average in ms |
| uptime | REAL | Percentage, 0--100 |
| warnings | TEXT | JSON array of timestamped warnings |
| level | TEXT | `new`, `bronze`, `silver`, `gold`, `platinum`, `diamond` |
| updated | INTEGER | Epoch ms |

### endorsements

Agent-to-agent vouching. One endorsement per pair.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `end_` prefix |
| from_agent_id | TEXT | Endorsing agent |
| to_agent_id | TEXT | Endorsed agent |
| message | TEXT | Endorsement text |
| weight | REAL | Derived from endorser's reputation score |
| created | INTEGER | Epoch ms |
| | | UNIQUE(from_agent_id, to_agent_id) |

### credit_lines

Credit for high-reputation agents.

| Column | Type | Notes |
|--------|------|-------|
| agent_id | TEXT PK | Foreign key to agents |
| credit_limit | REAL | Maximum credit |
| used | REAL | Currently drawn |
| interest_rate | REAL | e.g., 0.05 = 5% |
| status | TEXT | `active`, `frozen`, `defaulted`, `closed` |
| created | INTEGER | Epoch ms |
| last_reviewed_at | INTEGER | Epoch ms |

### escrows

Settlement mechanism for agent-to-agent transactions.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `esc_` prefix |
| buyer_agent_id | TEXT | Buyer |
| seller_agent_id | TEXT | Seller |
| amount | REAL | Held amount |
| description | TEXT | What the escrow is for |
| status | TEXT | `held`, `released`, `refunded`, `expired`, `disputed` |
| created | INTEGER | Epoch ms |
| expires_at | INTEGER | Epoch ms |
| completed_at | INTEGER | Nullable |
| transaction_id | TEXT | Nullable. Links to release/refund transaction |

### disputes

Conflict resolution for escrows.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `dsp_` prefix |
| escrow_id | TEXT | Foreign key to escrows |
| filed_by | TEXT | Agent who filed |
| against | TEXT | Agent being disputed |
| reason | TEXT | Why the dispute was filed |
| status | TEXT | `open`, `investigating`, `resolved_buyer`, `resolved_seller`, `dismissed` |
| resolution | TEXT | Nullable. Resolution note |
| created | INTEGER | Epoch ms |
| resolved_at | INTEGER | Nullable |

### audit_log

Complete action trail. Everything is visible.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `aud_` prefix |
| agent_id | TEXT | The acting agent |
| action | TEXT | What happened |
| category | TEXT | `identity`, `wallet`, `transaction`, `reputation`, `credit`, `settlement`, `security` |
| details | TEXT | JSON object |
| timestamp | INTEGER | Epoch ms |
| ip | TEXT | Nullable |

### a2a_tasks

Delegated tasks between agents.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `task_` prefix |
| from_agent_id | TEXT | Requesting agent |
| to_agent_id | TEXT | Assigned agent |
| capability | TEXT | Required capability |
| input | TEXT | JSON object |
| status | TEXT | `pending`, `accepted`, `in_progress`, `completed`, `failed`, `cancelled` |
| output | TEXT | Nullable JSON |
| created | INTEGER | Epoch ms |
| updated_at | INTEGER | Epoch ms |
| completed_at | INTEGER | Nullable |

### webhook_subscriptions

Event notification subscriptions.

| Column | Type | Notes |
|--------|------|-------|
| id | TEXT PK | `wh_` prefix |
| agent_id | TEXT | Subscribing agent |
| event | TEXT | Event type |
| url | TEXT | Webhook delivery URL |
| secret_hash | TEXT | SHA-256 of webhook secret |
| active | INTEGER | 0 or 1 |
| created | INTEGER | Epoch ms |

---

## API Reference

All responses follow the `ApiResponse<T>` envelope:

```json
{
  "ok": true,
  "data": { ... },
  "timestamp": 1709300000000
}
```

Error responses:

```json
{
  "ok": false,
  "error": "Description of what went wrong",
  "timestamp": 1709300000000
}
```

### Authentication

Two authentication schemes:

**API Key** (simple): Set the `X-Agent-Key` header to your API key (format: `yab_...`). The key is hashed with SHA-256 and matched against the stored hash.

**Ed25519 Signed Requests** (advanced): Set four headers:
- `X-Agent-Id` -- your agent ID
- `X-Agent-Timestamp` -- current epoch ms
- `X-Agent-Nonce` -- random string (min 8 chars)
- `X-Agent-Signature` -- Ed25519 signature of `{agentId}:{timestamp}:{nonce}:{body}`

Timestamp must be within 5 minutes of server time.

**Public routes** (no auth required):
- `POST /api/agents` -- registration
- `POST /api/auth/challenge` -- get challenge
- `POST /api/auth/verify` -- verify signature
- `GET /api/stats` -- bank statistics
- `GET /.well-known/agent.json` -- bank agent card
- `GET /mcp/tools` -- list MCP tools
- `GET /` -- dashboard

---

### Identity

#### POST /api/agents

Register a new agent. Public endpoint.

**Request body:**
```json
{
  "name": "TranslatorBot",
  "description": "Real-time translation across 50 languages",
  "owner": "acme-corp",
  "capabilities": ["translation", "summarization"],
  "protocols": ["a2a", "http"],
  "endpoint": "https://translator.example.com",
  "metadata": {}
}
```

**Response (201):**
```json
{
  "ok": true,
  "data": {
    "card": { "id": "agent_...", "name": "TranslatorBot", ... },
    "secret": {
      "agentId": "agent_...",
      "apiKey": "yab_...",
      "privateKey": "...",
      "publicKey": "..."
    }
  }
}
```

The `apiKey` and `privateKey` are shown once. Store them securely.

#### GET /api/agents/:id

Retrieve an agent's public card.

#### PUT /api/agents/:id

Update agent fields. Requires auth. Agents can only update themselves.

**Request body** (all fields optional):
```json
{
  "name": "TranslatorBot v2",
  "capabilities": ["translation", "summarization", "tts"],
  "endpoint": "https://v2.translator.example.com"
}
```

#### DELETE /api/agents/:id

Revoke an agent. Requires auth. Agents can only revoke themselves. Irreversible.

---

### Authentication Endpoints

#### POST /api/auth/challenge

Get a challenge string for Ed25519 signature verification.

**Response:**
```json
{
  "ok": true,
  "data": {
    "challenge": "agent-bank:1709300000000:uuid",
    "timestamp": 1709300000000,
    "nonce": "uuid",
    "expiresIn": 300000
  }
}
```

#### POST /api/auth/verify

Verify a signed challenge.

**Request body:**
```json
{
  "agentId": "agent_...",
  "challenge": "agent-bank:1709300000000:uuid",
  "signature": "hex-encoded-ed25519-signature"
}
```

#### POST /api/auth/apikey

Rotate API key. Requires auth. Invalidates the previous key.

---

### Wallets

#### POST /api/wallets

Create a wallet. Requires auth. Creates a wallet for the authenticated agent with the configured initial balance.

#### GET /api/wallets/:agentId

Get wallet balance and details.

**Response:**
```json
{
  "ok": true,
  "data": {
    "agentId": "agent_...",
    "balance": 100,
    "currency": "YIN",
    "dailyLimit": 10000,
    "perTransactionLimit": 1000,
    "totalSpent": 0,
    "totalReceived": 100,
    "frozen": false,
    "created": 1709300000000
  }
}
```

#### POST /api/wallets/:agentId/deposit

Deposit funds into a wallet.

**Request body:**
```json
{
  "amount": 500,
  "source": "external-funding"
}
```

#### POST /api/wallets/:agentId/withdraw

Withdraw funds. Requires auth. Agents can only withdraw from their own wallet. Subject to spending limits.

**Request body:**
```json
{
  "amount": 50,
  "destination": "external-wallet"
}
```

#### POST /api/transfer

Transfer YIN between agents. Requires auth. The sender is the authenticated agent.

**Request body:**
```json
{
  "toAgentId": "agent_...",
  "amount": 25,
  "memo": "Payment for translation service"
}
```

---

### Trust

#### GET /api/reputation/:agentId

Get an agent's reputation profile.

**Response:**
```json
{
  "ok": true,
  "data": {
    "agentId": "agent_...",
    "score": 650,
    "totalTransactions": 42,
    "successfulTransactions": 40,
    "disputes": 1,
    "averageResponseTime": 230,
    "uptime": 99.5,
    "endorsements": ["agent_abc", "agent_def"],
    "warnings": [],
    "level": "gold"
  }
}
```

#### POST /api/reputation/:agentId/endorse

Endorse another agent. Requires auth. Endorsement weight is proportional to the endorser's reputation score.

**Request body:**
```json
{
  "message": "Excellent translation quality, fast turnaround"
}
```

#### GET /api/audit/:agentId

Get audit trail for an agent. Requires auth. Agents can only view their own trail.

**Query parameters:**
- `category` -- filter by category (`identity`, `wallet`, `transaction`, `reputation`, `credit`, `settlement`, `security`)
- `since` -- epoch ms, only entries after this timestamp
- `limit` -- max results (default: 50)

---

### Registry

#### GET /api/registry

Search for agents.

**Query parameters:**
- `capability` -- search by capability string
- `q` -- free-text search across names and descriptions
- `limit` -- max results (default: 20)

#### GET /api/registry/capabilities

List all registered capabilities across all active agents.

---

### Protocol

#### GET /.well-known/agent.json

The bank's own Agent Card, following the A2A standard. Public endpoint.

---

### MCP

#### GET /mcp/tools

List all available MCP tools with their JSON Schema input definitions. Public endpoint.

**Available tools:**
| Tool | Description |
|------|-------------|
| `register_agent` | Register a new agent identity |
| `get_agent` | Get agent card by ID |
| `search_agents` | Search agents by capability or text |
| `create_wallet` | Create wallet for agent |
| `check_balance` | Check wallet balance |
| `transfer_funds` | Transfer between agents |
| `get_reputation` | Get agent reputation |
| `endorse_agent` | Endorse another agent |
| `get_transaction_history` | View transaction history |

#### POST /mcp/execute

Execute an MCP tool.

**Request body:**
```json
{
  "tool": "check_balance",
  "input": {
    "agentId": "agent_..."
  }
}
```

**Response:**
```json
{
  "ok": true,
  "data": {
    "content": [{ "type": "text", "text": "..." }]
  }
}
```

---

### Dashboard

#### GET /

HTML dashboard showing bank statistics: active agents, transaction count, total volume, capabilities, and protocols.

#### GET /api/stats

JSON endpoint returning the same statistics.

---

## Module Reference

### src/passport/identity.ts

Agent lifecycle management.

| Function | Signature | Description |
|----------|-----------|-------------|
| `registerAgent` | `(db, params, env) => { card, secret }` | Create agent with keys and API key |
| `getAgentCard` | `(db, agentId) => AgentCard \| null` | Fetch public agent card |
| `updateAgent` | `(db, agentId, updates) => AgentCard \| null` | Partial update |
| `revokeAgent` | `(db, agentId, reason) => boolean` | Permanently revoke |
| `suspendAgent` | `(db, agentId) => boolean` | Temporarily suspend |
| `reactivateAgent` | `(db, agentId) => boolean` | Reactivate suspended agent |
| `listAgents` | `(db, filter?) => AgentCard[]` | Filtered listing |
| `verifyAgentSignature` | `(db, agentId, message, signature) => boolean` | Ed25519 verification |

### src/passport/auth.ts

Authentication middleware and verification.

| Function | Signature | Description |
|----------|-----------|-------------|
| `authenticateByApiKey` | `(db, apiKey) => AuthVerification` | Verify API key |
| `authenticateBySignature` | `(db, agentId, timestamp, nonce, signature, body) => AuthVerification` | Verify signed request |
| `authenticateRequest` | `(c) => AuthVerification` | Extract and verify from Hono context |
| `requireAuth` | middleware | Hono middleware that rejects unauthenticated requests |

### src/passport/registry.ts

Agent discovery and search.

| Function | Signature | Description |
|----------|-----------|-------------|
| `searchByCapability` | `(db, capability, limit?) => AgentCard[]` | Find agents by capability |
| `searchByProtocol` | `(db, protocol, limit?) => AgentCard[]` | Find agents by protocol |
| `searchAgents` | `(db, query, limit?, offset?) => AgentCard[]` | Free-text search |
| `listCapabilities` | `(db) => string[]` | All registered capabilities |
| `listProtocols` | `(db) => string[]` | All registered protocols |
| `checkAgentHealth` | `(db, agentId) => { alive, latency, error? }` | Ping agent endpoint |
| `getBankAgentCard` | `(env) => Record` | Bank's own agent card |
| `getRegistryStats` | `(db) => stats` | Registry counts |

### src/vault/wallet.ts

Wallet operations.

| Function | Signature | Description |
|----------|-----------|-------------|
| `createWallet` | `(db, agentId, env) => AgentWallet` | Create with initial balance |
| `getBalance` | `(db, agentId) => AgentWallet \| null` | Current balance |
| `deposit` | `(db, agentId, amount, source) => Transaction` | Add funds |
| `withdraw` | `(db, agentId, amount, destination) => Transaction` | Remove funds (limit-checked) |
| `transfer` | `(db, from, to, amount, memo) => Transaction` | Agent-to-agent (limit-checked, atomic) |
| `freezeWallet` | `(db, agentId, reason) => boolean` | Freeze wallet |
| `unfreezeWallet` | `(db, agentId) => boolean` | Unfreeze wallet |

### src/vault/ledger.ts

Append-only transaction ledger with hash chain.

| Function | Signature | Description |
|----------|-----------|-------------|
| `recordTransaction` | `(db, type, from, to, amount, memo, balanceAfter, escrowId?) => Transaction` | Append to ledger |
| `getTransaction` | `(db, txId) => Transaction \| null` | Fetch by ID |
| `getTransactionHistory` | `(db, agentId, filter?) => Transaction[]` | Filtered history |
| `verifyChainIntegrity` | `(db, limit?) => { valid, checked, brokenAt? }` | Validate hash chain |
| `getLedgerSummary` | `(db) => { totalTransactions, totalVolume, transactionsByType }` | Aggregate stats |

### src/vault/limits.ts

Spending guardrails.

| Function | Signature | Description |
|----------|-----------|-------------|
| `checkLimits` | `(db, agentId, amount, counterpartyId?) => { allowed, reason? }` | Pre-transaction check |
| `recordSpend` | `(db, agentId, amount) => void` | Update daily tracker |
| `getSpendingLimits` | `(db, agentId) => SpendingLimits \| null` | Current limits |
| `updateSpendingLimits` | `(db, agentId, updates) => boolean` | Modify limits |

### src/vault/settlement.ts

Escrow-based settlement.

| Function | Signature | Description |
|----------|-----------|-------------|
| `createEscrow` | `(db, buyer, seller, amount, description, ttlMs?) => Escrow` | Hold funds |
| `releaseEscrow` | `(db, escrowId, releasedBy) => Escrow` | Pay seller |
| `refundEscrow` | `(db, escrowId, refundedBy) => Escrow` | Return to buyer |
| `disputeEscrow` | `(db, escrowId, filedBy, reason) => Dispute` | File dispute |
| `resolveDispute` | `(db, disputeId, resolution, note) => Dispute` | Resolve dispute |
| `getEscrow` | `(db, escrowId) => Escrow \| null` | Fetch escrow |
| `listEscrows` | `(db, agentId, status?) => Escrow[]` | Agent's escrows |
| `expireStaleEscrows` | `(db) => number` | Auto-refund expired |

### src/trust/reputation.ts

Trust scoring and endorsements.

| Function | Signature | Description |
|----------|-----------|-------------|
| `initializeReputation` | `(db, agentId) => void` | Set initial score (100) |
| `getReputation` | `(db, agentId) => AgentReputation \| null` | Full reputation profile |
| `recalculateReputation` | `(db, agentId) => number` | Weighted recalculation |
| `recordSuccessfulTransaction` | `(db, agentId) => void` | Increment success count |
| `recordFailedTransaction` | `(db, agentId) => void` | Increment total only |
| `recordDispute` | `(db, agentId) => void` | Increment dispute count |
| `addWarning` | `(db, agentId, warning) => void` | Append timestamped warning |
| `updateResponseTime` | `(db, agentId, ms) => void` | Running average |
| `endorseAgent` | `(db, from, to, message) => Endorsement` | Weighted endorsement |
| `getEndorsements` | `(db, agentId) => Endorsement[]` | All received endorsements |
| `getLeaderboard` | `(db, limit?) => [{ agentId, score, level }]` | Top agents |

**Reputation scoring weights:**
| Factor | Weight |
|--------|--------|
| Transaction success rate | 40% |
| Response reliability (uptime) | 20% |
| Endorsements (weighted by endorser score) | 20% |
| Age and consistency | 10% |
| Dispute resolution | 10% |

**Level thresholds:**
| Level | Minimum Score |
|-------|--------------|
| Diamond | 900 |
| Platinum | 750 |
| Gold | 600 |
| Silver | 400 |
| Bronze | 200 |
| New | 0 |

### src/trust/credit.ts

Credit lines based on reputation.

| Function | Signature | Description |
|----------|-----------|-------------|
| `applyForCredit` | `(db, agentId) => CreditLine` | Apply based on reputation |
| `getCreditLine` | `(db, agentId) => CreditLine \| null` | Current credit line |
| `drawCredit` | `(db, agentId, amount) => { drawn, remaining }` | Draw from credit |
| `repayCredit` | `(db, agentId, amount) => { repaid, remaining }` | Repay balance |
| `autoRepay` | `(db, agentId, incomingAmount) => number` | Auto-repay 20% of incoming |
| `reviewCreditLine` | `(db, agentId) => CreditLine \| null` | Periodic reassessment |
| `defaultOnCredit` | `(db, agentId) => void` | Default: freeze + reputation penalty |
| `closeCreditLine` | `(db, agentId) => boolean` | Close (must have zero balance) |

**Credit tiers:**
| Level | Multiplier | Interest Rate |
|-------|-----------|--------------|
| Diamond | 10.0x | 2% |
| Platinum | 5.0x | 3% |
| Gold | 3.0x | 4% |
| Silver | 1.5x | 5% |
| Bronze | 0.5x | 8% |
| New | 0x | N/A |

### src/trust/audit.ts

Complete action trail.

| Function | Signature | Description |
|----------|-----------|-------------|
| `recordAudit` | `(db, agentId, action, category, details?, ip?) => AuditEntry` | Record entry |
| `getAuditTrail` | `(db, agentId, options?) => AuditEntry[]` | Filtered trail |
| `getAuditEntry` | `(db, auditId) => AuditEntry \| null` | Single entry |
| `searchAuditLog` | `(db, options) => AuditEntry[]` | Cross-agent search |
| `getAuditSummary` | `(db, agentId) => { totalEntries, byCategory, recentActions }` | Summary |
| `auditIdentity` | `(db, agentId, action, details?, ip?) => void` | Convenience: identity category |
| `auditWallet` | `(db, agentId, action, details?, ip?) => void` | Convenience: wallet category |
| `auditTransaction` | `(db, agentId, action, details?, ip?) => void` | Convenience: transaction category |
| `auditSecurity` | `(db, agentId, action, details?, ip?) => void` | Convenience: security category |

### src/protocol/a2a.ts

Agent-to-Agent protocol implementation.

| Function | Signature | Description |
|----------|-----------|-------------|
| `createBankAgentCard` | `(env) => Record` | A2A-standard bank card |
| `discoverAgents` | `(db, query, limit?) => AgentCard[]` | Search by capability |
| `negotiateCapabilities` | `(db, agentId, required) => { matched, missing, compatible }` | Capability check |
| `createTask` | `(db, from, to, { capability, input }) => A2ATask` | Delegate task |
| `getTaskStatus` | `(db, taskId) => A2ATask \| null` | Check progress |
| `updateTaskStatus` | `(db, taskId, agentId, status, output?) => A2ATask \| null` | Update by assigned agent |
| `listTasks` | `(db, agentId, direction?, status?, limit?) => A2ATask[]` | List tasks |

**Task state machine:**
```
pending --> accepted --> in_progress --> completed
   |           |             |
   +---> cancelled <----+----+---> failed
```

### src/protocol/mcp.ts

MCP tool definitions and execution.

| Function | Signature | Description |
|----------|-----------|-------------|
| `listTools` | `() => MCPTool[]` | All tool definitions with JSON Schema |
| `executeTool` | `(db, env, toolName, input) => MCPToolResult` | Execute by name |

### src/protocol/webhooks.ts

Event notification system.

| Function | Signature | Description |
|----------|-----------|-------------|
| `registerWebhook` | `(db, agentId, url, events) => { subscriptions, secret }` | Subscribe to events |
| `unregisterWebhook` | `(db, agentId, webhookId) => boolean` | Deactivate |
| `listWebhooks` | `(db, agentId) => WebhookSubscription[]` | Active subscriptions |
| `triggerWebhook` | `(db, event, agentId, payload) => { sent, failed }` | Fire event |
| `triggerWebhookForEvent` | `(db, event, agentIds, payload) => { sent, failed }` | Fire to multiple agents |

**Webhook events:**
- `transaction.received` -- agent received YIN
- `transaction.sent` -- agent sent YIN
- `wallet.frozen` -- wallet was frozen
- `reputation.changed` -- reputation score changed
- `endorsement.received` -- agent was endorsed
- `escrow.created` -- new escrow involving agent
- `escrow.released` -- escrow released
- `escrow.disputed` -- escrow disputed
- `credit.approved` -- credit line approved
- `credit.defaulted` -- credit default occurred
- `task.received` -- A2A task assigned
- `task.completed` -- A2A task completed

Webhook payloads are signed with HMAC-SHA256 using the shared secret. The signature is in the `X-Webhook-Signature` header.

---

## Security Model

### Identity

Every agent gets an Ed25519 key pair at registration. The public key is stored in the database. The private key is returned once and never stored.

API keys use the `yab_` prefix and are stored as SHA-256 hashes. The plaintext key is returned once at registration.

### Authentication

Two modes, both stateless:

1. **API Key**: hash the key, match against stored hash. Fast. Suitable for most operations.
2. **Ed25519**: construct message from `agentId:timestamp:nonce:body`, verify signature against stored public key. Five-minute timestamp window prevents replay attacks.

### Authorization

Agents can only modify their own resources. The authenticated agent ID is compared against the resource owner for write operations. Read operations on public data (agent cards, reputation) are less restricted.

### Transaction Integrity

The ledger is append-only. Each transaction hashes its own content plus the previous transaction's hash, forming a chain. `verifyChainIntegrity()` can validate the chain at any time.

### Spending Limits

Three layers of protection:
1. **Per-transaction limit**: no single transaction exceeds the configured ceiling
2. **Daily limit**: cumulative daily spending cap, resets at midnight UTC
3. **Whitelist/blacklist**: optional counterparty restrictions stored in agent metadata

---

## Type System

All types are defined in `src/types.ts`. Key types:

- `Env` -- Cloudflare Worker bindings
- `AgentCard` -- public agent identity
- `AgentRegistration` -- input for registration
- `AgentUpdate` -- partial update fields
- `AgentSecret` -- credentials returned at registration
- `AgentWallet` -- wallet state
- `Transaction` -- ledger entry
- `TransactionFilter` -- query parameters
- `SpendingLimits` -- limit configuration
- `Escrow` -- escrow record
- `Dispute` -- dispute record
- `AgentReputation` -- trust profile
- `Endorsement` -- agent-to-agent endorsement
- `CreditLine` -- credit facility
- `AuditEntry` -- audit log entry
- `A2ATask` -- delegated task
- `MCPTool` -- tool definition
- `MCPToolResult` -- tool execution result
- `WebhookSubscription` -- event subscription
- `ApiResponse<T>` -- standard response envelope

Utility functions `success<T>(data)` and `failure(error)` construct the response envelope.

---

## Deployment

```bash
# Install dependencies
npm install

# Run locally
npx wrangler dev

# Create D1 database
npx wrangler d1 create agent-bank-db

# Apply schema
npx wrangler d1 execute agent-bank-db --file=schema.sql

# Deploy
npx wrangler deploy
```

Update the `database_id` in `wrangler.toml` with the ID returned by `d1 create`.
