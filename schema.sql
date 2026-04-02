-- ============================================================================
-- AGENT CENTRAL BANK — DATABASE SCHEMA
-- D1 (SQLite) schema for the agent economy's financial infrastructure.
-- ============================================================================

-- Agents: The identity registry
CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner TEXT NOT NULL,
    capabilities TEXT NOT NULL DEFAULT '[]',       -- JSON array
    protocols TEXT NOT NULL DEFAULT '[]',           -- JSON array
    endpoint TEXT NOT NULL DEFAULT '',
    public_key TEXT NOT NULL,
    api_key_hash TEXT NOT NULL,                     -- SHA-256 hash of API key
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
    metadata TEXT NOT NULL DEFAULT '{}',            -- JSON object
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(owner);
CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
CREATE INDEX IF NOT EXISTS idx_agents_api_key_hash ON agents(api_key_hash);

-- Wallets: One per agent
CREATE TABLE IF NOT EXISTS wallets (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    balance REAL NOT NULL DEFAULT 0 CHECK (balance >= 0),
    currency TEXT NOT NULL DEFAULT 'USDC',
    daily_limit REAL NOT NULL DEFAULT 10000,
    per_transaction_limit REAL NOT NULL DEFAULT 1000,
    total_spent REAL NOT NULL DEFAULT 0,
    total_received REAL NOT NULL DEFAULT 0,
    spent_today REAL NOT NULL DEFAULT 0,
    spent_today_date TEXT NOT NULL DEFAULT '',      -- YYYY-MM-DD for daily reset
    frozen INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL
);

-- Transactions: Append-only ledger with hash chain
CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('deposit', 'withdrawal', 'transfer', 'fee', 'reward', 'escrow_hold', 'escrow_release', 'escrow_refund')),
    from_agent TEXT NOT NULL,                      -- Agent ID or 'SYSTEM'
    to_agent TEXT NOT NULL,                        -- Agent ID or 'SYSTEM'
    amount REAL NOT NULL CHECK (amount > 0),
    memo TEXT NOT NULL DEFAULT '',
    timestamp INTEGER NOT NULL,
    balance_after REAL NOT NULL,
    hash TEXT NOT NULL,
    prev_hash TEXT NOT NULL DEFAULT 'GENESIS',
    escrow_id TEXT,
    created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tx_from ON transactions(from_agent);
CREATE INDEX IF NOT EXISTS idx_tx_to ON transactions(to_agent);
CREATE INDEX IF NOT EXISTS idx_tx_timestamp ON transactions(timestamp);
CREATE INDEX IF NOT EXISTS idx_tx_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_tx_escrow ON transactions(escrow_id);

-- Reputation: Agent trust scores
CREATE TABLE IF NOT EXISTS reputation (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    score INTEGER NOT NULL DEFAULT 100,            -- 0-1000
    total_transactions INTEGER NOT NULL DEFAULT 0,
    successful_transactions INTEGER NOT NULL DEFAULT 0,
    disputes INTEGER NOT NULL DEFAULT 0,
    average_response_time REAL NOT NULL DEFAULT 0, -- ms
    uptime REAL NOT NULL DEFAULT 100,              -- percentage
    warnings TEXT NOT NULL DEFAULT '[]',            -- JSON array
    level TEXT NOT NULL DEFAULT 'new' CHECK (level IN ('new', 'bronze', 'silver', 'gold', 'platinum', 'diamond')),
    updated INTEGER NOT NULL
);

-- Endorsements: Agent-to-agent vouching
CREATE TABLE IF NOT EXISTS endorsements (
    id TEXT PRIMARY KEY,
    from_agent_id TEXT NOT NULL REFERENCES agents(id),
    to_agent_id TEXT NOT NULL REFERENCES agents(id),
    message TEXT NOT NULL DEFAULT '',
    weight REAL NOT NULL DEFAULT 1.0,
    created INTEGER NOT NULL,
    UNIQUE(from_agent_id, to_agent_id)
);

CREATE INDEX IF NOT EXISTS idx_endorsements_to ON endorsements(to_agent_id);
CREATE INDEX IF NOT EXISTS idx_endorsements_from ON endorsements(from_agent_id);

-- Credit lines: For high-reputation agents
CREATE TABLE IF NOT EXISTS credit_lines (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    credit_limit REAL NOT NULL DEFAULT 0,
    used REAL NOT NULL DEFAULT 0,
    interest_rate REAL NOT NULL DEFAULT 0.05,       -- 5% default
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'defaulted', 'closed')),
    created INTEGER NOT NULL,
    last_reviewed_at INTEGER NOT NULL
);

-- Escrows: Settlement mechanism
CREATE TABLE IF NOT EXISTS escrows (
    id TEXT PRIMARY KEY,
    buyer_agent_id TEXT NOT NULL REFERENCES agents(id),
    seller_agent_id TEXT NOT NULL REFERENCES agents(id),
    amount REAL NOT NULL CHECK (amount > 0),
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'refunded', 'expired', 'disputed')),
    created INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    completed_at INTEGER,
    transaction_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_escrows_buyer ON escrows(buyer_agent_id);
CREATE INDEX IF NOT EXISTS idx_escrows_seller ON escrows(seller_agent_id);
CREATE INDEX IF NOT EXISTS idx_escrows_status ON escrows(status);

-- Disputes: Conflict resolution
CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    escrow_id TEXT NOT NULL REFERENCES escrows(id),
    filed_by TEXT NOT NULL REFERENCES agents(id),
    against TEXT NOT NULL REFERENCES agents(id),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved_buyer', 'resolved_seller', 'dismissed')),
    resolution TEXT,
    created INTEGER NOT NULL,
    resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_disputes_escrow ON disputes(escrow_id);
CREATE INDEX IF NOT EXISTS idx_disputes_status ON disputes(status);

-- Audit log: Everything is visible
CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    action TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('identity', 'wallet', 'transaction', 'reputation', 'credit', 'settlement', 'security')),
    details TEXT NOT NULL DEFAULT '{}',             -- JSON object
    timestamp INTEGER NOT NULL,
    ip TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_agent ON audit_log(agent_id);
CREATE INDEX IF NOT EXISTS idx_audit_category ON audit_log(category);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);

-- A2A Tasks: Agent-to-agent task delegation
CREATE TABLE IF NOT EXISTS a2a_tasks (
    id TEXT PRIMARY KEY,
    from_agent_id TEXT NOT NULL,
    to_agent_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    input TEXT NOT NULL DEFAULT '{}',               -- JSON
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'in_progress', 'completed', 'failed', 'cancelled')),
    output TEXT,                                    -- JSON, nullable
    created INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tasks_from ON a2a_tasks(from_agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_to ON a2a_tasks(to_agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON a2a_tasks(status);

-- Webhook subscriptions
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    event TEXT NOT NULL,
    url TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_agent ON webhook_subscriptions(agent_id);
CREATE INDEX IF NOT EXISTS idx_webhooks_event ON webhook_subscriptions(event);

-- ============================================================================
-- CRYPTO GATEWAY LAYER
-- ============================================================================

-- Invoices: Payment requests (YIN internal or on-chain USDC/ETH)
CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    from_agent_id TEXT NOT NULL REFERENCES agents(id),
    description TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'USDC' CHECK (currency IN ('USDC', 'ETH')),
    chain TEXT CHECK (chain IN ('ethereum', 'polygon', 'base', 'arbitrum')),
    payment_address TEXT,                              -- on-chain address (for USDC/ETH)
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired', 'cancelled')),
    paid_by TEXT,                                      -- agent_id (YIN) or NULL (on-chain)
    paid_at INTEGER,
    payment_proof TEXT,                                -- internal tx_id or on-chain tx_hash
    expires_at INTEGER NOT NULL,
    created INTEGER NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_invoices_from   ON invoices(from_agent_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_paid   ON invoices(paid_by);

-- Payment streams: Metered, ongoing payments (pay-per-token, per-second, etc.)
CREATE TABLE IF NOT EXISTS payment_streams (
    id TEXT PRIMARY KEY,
    payer_agent_id TEXT NOT NULL REFERENCES agents(id),
    payee_agent_id TEXT NOT NULL REFERENCES agents(id),
    rate REAL NOT NULL CHECK (rate > 0),               -- YIN per unit
    unit TEXT NOT NULL DEFAULT 'request' CHECK (unit IN ('second', 'token', 'request', 'compute_unit', 'byte')),
    accumulated REAL NOT NULL DEFAULT 0,               -- YIN owed, not yet settled
    total_units REAL NOT NULL DEFAULT 0,               -- cumulative units consumed
    total_paid REAL NOT NULL DEFAULT 0,                -- cumulative YIN settled
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
    opened_at INTEGER NOT NULL,
    last_settled_at INTEGER NOT NULL,
    closed_at INTEGER,
    metadata TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_streams_payer  ON payment_streams(payer_agent_id);
CREATE INDEX IF NOT EXISTS idx_streams_payee  ON payment_streams(payee_agent_id);
CREATE INDEX IF NOT EXISTS idx_streams_status ON payment_streams(status);

-- Payment channels: Bilateral off-chain value channels (settle once at close)
CREATE TABLE IF NOT EXISTS payment_channels (
    id TEXT PRIMARY KEY,
    agent_a TEXT NOT NULL REFERENCES agents(id),       -- lexicographically smaller ID
    agent_b TEXT NOT NULL REFERENCES agents(id),
    limit_a REAL NOT NULL DEFAULT 1000,                -- max agentA can owe agentB
    limit_b REAL NOT NULL DEFAULT 1000,                -- max agentB can owe agentA
    net_flow REAL NOT NULL DEFAULT 0,                  -- positive = A→B, negative = B→A
    tx_count INTEGER NOT NULL DEFAULT 0,               -- off-chain updates recorded
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closing', 'closed')),
    opened_at INTEGER NOT NULL,
    closed_at INTEGER,
    settled_tx_id TEXT,                                -- internal tx_id on close
    UNIQUE (agent_a, agent_b)
);

CREATE INDEX IF NOT EXISTS idx_channels_a      ON payment_channels(agent_a);
CREATE INDEX IF NOT EXISTS idx_channels_b      ON payment_channels(agent_b);
CREATE INDEX IF NOT EXISTS idx_channels_status ON payment_channels(status);
