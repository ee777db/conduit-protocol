// ============================================================================
// AGENT CENTRAL BANK — Main Worker
// The API layer. Every route. Every guard. One entry point.
// ============================================================================

import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";
import { success, failure } from "./types";

// --- Passport (Identity) ---
import {
  registerAgent,
  getAgentCard,
  updateAgent,
  revokeAgent,
} from "./passport/identity";
import { authenticateByApiKey } from "./passport/auth";
import {
  searchByCapability,
  searchAgents,
  listCapabilities,
  getRegistryStats,
} from "./passport/registry";
import { initializeReputation, getReputation, endorseAgent } from "./trust/reputation";

// --- Vault (Financial) ---
import {
  createWallet,
  getBalance,
  deposit,
  withdraw,
  transfer,
} from "./vault/wallet";
import { getLedgerSummary } from "./vault/ledger";

// --- Trust ---
import {
  getAuditTrail,
  auditIdentity,
  auditWallet,
  auditTransaction,
  auditSecurity,
} from "./trust/audit";

// --- Protocol ---
import { createBankAgentCard } from "./protocol/a2a";
import { listTools, executeTool } from "./protocol/mcp";
import { triggerWebhook } from "./protocol/webhooks";
import { buildPaymentRequired, verifyX402Payment } from "./protocol/x402";

// --- Vault: Settlement & Credit ---
import {
  createEscrow,
  releaseEscrow,
  refundEscrow,
  disputeEscrow,
  getEscrow,
  listEscrows,
  expireStaleEscrows,
} from "./vault/settlement";
import {
  applyForCredit,
  getCreditLine,
  drawCredit,
  repayCredit,
} from "./trust/credit";
import {
  createInvoice,
  getInvoice,
  listInvoices,
  payInvoiceYin,
  verifyInvoicePayment,
  cancelInvoice,
  expireStaleInvoices,
} from "./protocol/invoice";

// --- Vault: Streams, Channels, Chain ---
import {
  openStream,
  getStream,
  listStreams,
  tickStream,
  settleStream,
  pauseStream,
  resumeStream,
  closeStream,
} from "./vault/stream";
import {
  openChannel,
  getChannel,
  listChannels,
  updateChannel,
  closeChannel,
} from "./vault/channel";
import { getSupportedChains } from "./vault/chain";
import { calculateFee, collectFee, getTreasuryBalance } from "./vault/fee";

// ============================================================================
// App
// ============================================================================

type HonoEnv = { Bindings: Env; Variables: { agentId: string } };

const app = new Hono<HonoEnv>();

// --- Global Middleware ---

app.use("*", cors({ origin: "*", allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"] }));

// --- Auth Middleware for /api/* routes ---
// Skip: POST /api/agents (registration), GET /.well-known/*, GET /mcp/tools, GET /

app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  const method = c.req.method;

  // Public routes that skip auth
  if (method === "POST" && path === "/api/agents") return next();
  if (method === "POST" && path === "/api/auth/challenge") return next();
  if (method === "POST" && path === "/api/auth/verify") return next();
  if (method === "GET" && path === "/api/stats") return next();

  // Everything else requires auth
  const apiKey = c.req.header("X-Agent-Key");
  if (!apiKey) {
    return c.json(failure("Authentication required. Provide X-Agent-Key header."), 401);
  }

  const auth = await authenticateByApiKey(c.env.DB, apiKey);
  if (!auth.valid || !auth.agentId) {
    return c.json(failure(auth.error ?? "Authentication failed"), 401);
  }

  c.set("agentId", auth.agentId);
  return next();
});

// ============================================================================
// DASHBOARD
// ============================================================================

app.get("/", async (c) => {
  const db = c.env.DB;
  const registryStats = await getRegistryStats(db);
  const ledgerStats = await getLedgerSummary(db);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${c.env.BANK_NAME}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
      background: #050505; color: #c8c8c8; min-height: 100vh;
      display: flex; align-items: center; justify-content: center;
    }
    .container { max-width: 860px; width: 100%; padding: 4rem 2rem; }
    h1 {
      font-size: 1.1rem; font-weight: 400; letter-spacing: 0.3em;
      text-transform: uppercase; color: #ffffff; margin-bottom: 0.4rem;
    }
    .subtitle { font-size: 0.78rem; color: #444; margin-bottom: 3rem; letter-spacing: 0.08em; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1px; margin-bottom: 3rem; background: #111; }
    .stat { background: #080808; padding: 1.5rem 1rem; text-align: center; }
    .stat-value { font-size: 1.8rem; font-weight: 200; color: #fff; font-variant-numeric: tabular-nums; }
    .stat-label { font-size: 0.65rem; color: #444; text-transform: uppercase; letter-spacing: 0.12em; margin-top: 0.4rem; }
    .section { margin-bottom: 2rem; }
    .section-title { font-size: 0.65rem; color: #333; text-transform: uppercase; letter-spacing: 0.2em; margin-bottom: 0.75rem; }
    .endpoints { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: #111; }
    .endpoint {
      font-size: 0.7rem; color: #3a3a3a; padding: 0.45rem 0.6rem;
      background: #080808;
    }
    .endpoint .method { color: #555; margin-right: 0.4em; }
    .endpoint .path   { color: #3a3a3a; }
    .divider { height: 1px; background: #111; margin: 2rem 0; }
    .footer { margin-top: 2.5rem; text-align: center; font-size: 0.65rem; color: #252525; letter-spacing: 0.08em; }
    .pill {
      display: inline-block; font-size: 0.6rem; padding: 0.15rem 0.5rem;
      border: 1px solid #1a1a1a; border-radius: 2px; color: #333;
      text-transform: uppercase; letter-spacing: 0.1em; margin-right: 0.4rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>${c.env.BANK_NAME}</h1>
    <p class="subtitle">payment infrastructure for the agent economy &nbsp;&middot;&nbsp; powered by USDC</p>

    <div class="grid">
      <div class="stat">
        <div class="stat-value">${registryStats.activeAgents}</div>
        <div class="stat-label">Active Agents</div>
      </div>
      <div class="stat">
        <div class="stat-value">${ledgerStats.totalTransactions}</div>
        <div class="stat-label">Transactions</div>
      </div>
      <div class="stat">
        <div class="stat-value">${formatVolume(ledgerStats.totalVolume)}</div>
        <div class="stat-label">Volume (USDC)</div>
      </div>
      <div class="stat">
        <div class="stat-value">${registryStats.totalAgents}</div>
        <div class="stat-label">Total Agents</div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Identity &amp; Auth</div>
      <div class="endpoints">
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/agents</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/api/agents/:id</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/auth/challenge</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/api/registry</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/.well-known/agent.json</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/auth/apikey</span></div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Payments</div>
      <div class="endpoints">
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/transfer</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/api/wallets/:id</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/invoices</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/invoices/:id/pay</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/invoices/:id/verify-payment</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/api/chain/supported</span></div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Streaming &amp; Channels</div>
      <div class="endpoints">
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/streams</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/streams/:id/tick</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/streams/:id/settle</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/channels</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/channels/:id/pay</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/channels/:id/close</span></div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Escrow &amp; Credit</div>
      <div class="endpoints">
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/escrow</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/escrow/:id/release</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/escrow/:id/dispute</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/credit/apply</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/credit/:id/draw</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/credit/:id/repay</span></div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Trust &amp; Protocol</div>
      <div class="endpoints">
        <div class="endpoint"><span class="method">GET</span><span class="path">/api/reputation/:id</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/reputation/:id/endorse</span></div>
        <div class="endpoint"><span class="method">GET</span><span class="path">/mcp/tools</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/mcp/execute</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/x402/requirement</span></div>
        <div class="endpoint"><span class="method">POST</span><span class="path">/api/x402/verify</span></div>
      </div>
    </div>

    <div class="divider"></div>

    <div class="footer">
      <span class="pill">x402</span>
      <span class="pill">MCP</span>
      <span class="pill">A2A</span>
      <span class="pill">USDC</span>
      <span class="pill">Base</span>
      <span class="pill">Ethereum</span>
      <span class="pill">Polygon</span>
      <span class="pill">Arbitrum</span>
      &nbsp;&middot;&nbsp;
      ${registryStats.activeAgents} agents &middot; ${ledgerStats.totalTransactions} transactions
    </div>
  </div>
</body>
</html>`;

  return c.html(html);
});

// ============================================================================
// STATS
// ============================================================================

app.get("/api/stats", async (c) => {
  const db = c.env.DB;
  const [registry, ledger, treasury] = await Promise.all([
    getRegistryStats(db),
    getLedgerSummary(db),
    getTreasuryBalance(db),
  ]);

  return c.json(
    success({
      bank: c.env.BANK_NAME,
      agents: registry,
      ledger,
      treasury: { balance: treasury, currency: "USDC" },
      fee: { onchain: "0.1%", internal: "free" },
    })
  );
});

// ============================================================================
// IDENTITY — /api/agents
// ============================================================================

// Register new agent (public — no auth)
app.post("/api/agents", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json();

  if (!body.name || !body.owner) {
    return c.json(failure("'name' and 'owner' are required"), 400);
  }

  try {
    const result = await registerAgent(
      db,
      {
        name: body.name,
        description: body.description ?? "",
        owner: body.owner,
        capabilities: body.capabilities ?? [],
        protocols: body.protocols ?? [],
        endpoint: body.endpoint ?? "",
        metadata: body.metadata ?? {},
      },
      c.env
    );

    // Initialize reputation for new agent
    await initializeReputation(db, result.card.id);

    await auditIdentity(db, result.card.id, "agent.registered", {
      name: result.card.name,
      owner: result.card.owner,
    });

    return c.json(success(result), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Registration failed"), 400);
  }
});

// Get agent card
app.get("/api/agents/:id", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("id");

  const card = await getAgentCard(db, agentId);
  if (!card) {
    return c.json(failure("Agent not found"), 404);
  }

  return c.json(success(card));
});

// Update agent
app.put("/api/agents/:id", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("id");
  const callerAgentId = c.get("agentId");

  // Agents can only update themselves
  if (callerAgentId !== agentId) {
    return c.json(failure("Cannot update another agent"), 403);
  }

  const body = await c.req.json();

  try {
    const updated = await updateAgent(db, agentId, {
      name: body.name,
      description: body.description,
      capabilities: body.capabilities,
      protocols: body.protocols,
      endpoint: body.endpoint,
      metadata: body.metadata,
    });

    if (!updated) {
      return c.json(failure("Agent not found or revoked"), 404);
    }

    await auditIdentity(db, agentId, "agent.updated", { fields: Object.keys(body) });

    return c.json(success(updated));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Update failed"), 400);
  }
});

// Revoke agent
app.delete("/api/agents/:id", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("id");
  const callerAgentId = c.get("agentId");

  if (callerAgentId !== agentId) {
    return c.json(failure("Cannot revoke another agent"), 403);
  }

  const revoked = await revokeAgent(db, agentId, "Self-revocation");
  if (!revoked) {
    return c.json(failure("Agent not found or already revoked"), 404);
  }

  await auditIdentity(db, agentId, "agent.revoked", { reason: "Self-revocation" });

  return c.json(success({ revoked: true }));
});

// ============================================================================
// AUTHENTICATION — /api/auth
// ============================================================================

// Generate challenge
app.post("/api/auth/challenge", async (c) => {
  const nonce = crypto.randomUUID();
  const timestamp = Date.now();
  const challenge = `agent-bank:${timestamp}:${nonce}`;

  return c.json(
    success({
      challenge,
      timestamp,
      nonce,
      expiresIn: 300000, // 5 minutes
      instructions:
        "Sign the challenge string with your Ed25519 private key and submit to /api/auth/verify",
    })
  );
});

// Verify signed challenge
app.post("/api/auth/verify", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json();

  if (!body.agentId || !body.signature || !body.challenge) {
    return c.json(failure("'agentId', 'signature', and 'challenge' are required"), 400);
  }

  // Import the verification function
  const { verifyAgentSignature } = await import("./passport/identity");

  const valid = await verifyAgentSignature(
    db,
    body.agentId,
    body.challenge,
    body.signature
  );

  if (!valid) {
    await auditSecurity(db, body.agentId ?? "unknown", "auth.verify.failed", {
      method: "signature",
    });
    return c.json(failure("Signature verification failed"), 401);
  }

  await auditSecurity(db, body.agentId, "auth.verify.success", {
    method: "signature",
  });

  return c.json(success({ verified: true, agentId: body.agentId }));
});

// Generate API key (for existing agents re-keying)
app.post("/api/auth/apikey", async (c) => {
  const db = c.env.DB;
  const callerAgentId = c.get("agentId");

  // Generate new API key
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const newApiKey = `yab_${Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("")}`;

  // Hash and store
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(newApiKey));
  const newHash = Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  await db
    .prepare("UPDATE agents SET api_key_hash = ?, updated = ? WHERE id = ?")
    .bind(newHash, Date.now(), callerAgentId)
    .run();

  await auditSecurity(db, callerAgentId, "apikey.rotated", {});

  return c.json(
    success({
      apiKey: newApiKey,
      message: "API key rotated. The old key is now invalid. Store this securely.",
    })
  );
});

// ============================================================================
// WALLETS — /api/wallets
// ============================================================================

// Create wallet
app.post("/api/wallets", async (c) => {
  const db = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body = await c.req.json().catch(() => ({}));
  const targetAgentId = (body as any).agentId ?? callerAgentId;

  // Agents can only create wallets for themselves
  if (targetAgentId !== callerAgentId) {
    return c.json(failure("Cannot create wallet for another agent"), 403);
  }

  try {
    const wallet = await createWallet(db, targetAgentId, c.env);
    await auditWallet(db, targetAgentId, "wallet.created", {
      initialBalance: parseFloat(c.env.INITIAL_BALANCE),
    });

    return c.json(success(wallet), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Wallet creation failed"), 400);
  }
});

// Get balance
app.get("/api/wallets/:agentId", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("agentId");

  const wallet = await getBalance(db, agentId);
  if (!wallet) {
    return c.json(failure("Wallet not found"), 404);
  }

  return c.json(success(wallet));
});

// Deposit
app.post("/api/wallets/:agentId/deposit", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("agentId");
  const callerAgentId = c.get("agentId");
  const body = await c.req.json();

  if (!body.amount || body.amount <= 0) {
    return c.json(failure("'amount' must be a positive number"), 400);
  }

  try {
    const fee = calculateFee(body.amount, "onchain_deposit");
    const tx  = await deposit(db, agentId, fee.net, body.source ?? callerAgentId);

    // Collect fee asynchronously — transparent in audit log
    if (fee.fee > 0) {
      c.executionCtx.waitUntil(collectFee(db, agentId, fee));
    }

    await auditTransaction(db, agentId, "deposit", {
      gross: body.amount, fee: fee.fee, net: fee.net,
      source: body.source ?? callerAgentId, txId: tx.id,
    });

    return c.json(success({ tx, fee }), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Deposit failed"), 400);
  }
});

// Withdraw
app.post("/api/wallets/:agentId/withdraw", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("agentId");
  const callerAgentId = c.get("agentId");
  const body = await c.req.json();

  // Agents can only withdraw from their own wallet
  if (callerAgentId !== agentId) {
    return c.json(failure("Cannot withdraw from another agent's wallet"), 403);
  }

  if (!body.amount || body.amount <= 0) {
    return c.json(failure("'amount' must be a positive number"), 400);
  }

  try {
    const fee = calculateFee(body.amount, "onchain_withdraw");
    const tx  = await withdraw(db, agentId, body.amount, body.destination ?? "external");

    if (fee.fee > 0) {
      c.executionCtx.waitUntil(collectFee(db, agentId, fee));
    }

    await auditTransaction(db, agentId, "withdrawal", {
      gross: body.amount, fee: fee.fee, net: fee.net,
      destination: body.destination ?? "external", txId: tx.id,
    });

    return c.json(success({ tx, fee }));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Withdrawal failed"), 400);
  }
});

// Transfer
app.post("/api/transfer", async (c) => {
  const db = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body = await c.req.json();

  if (!body.toAgentId || !body.amount || !body.memo) {
    return c.json(failure("'toAgentId', 'amount', and 'memo' are required"), 400);
  }

  if (body.amount <= 0) {
    return c.json(failure("'amount' must be positive"), 400);
  }

  try {
    const tx = await transfer(db, callerAgentId, body.toAgentId, body.amount, body.memo);
    await auditTransaction(db, callerAgentId, "transfer", {
      to: body.toAgentId,
      amount: body.amount,
      memo: body.memo,
      txId: tx.id,
    });

    // Fire webhooks asynchronously (best-effort)
    c.executionCtx.waitUntil(
      Promise.all([
        triggerWebhook(db, "transaction.sent", callerAgentId, {
          txId: tx.id,
          to: body.toAgentId,
          amount: body.amount,
        }),
        triggerWebhook(db, "transaction.received", body.toAgentId, {
          txId: tx.id,
          from: callerAgentId,
          amount: body.amount,
        }),
      ])
    );

    return c.json(success(tx), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Transfer failed"), 400);
  }
});

// ============================================================================
// TRUST — /api/reputation, /api/audit
// ============================================================================

// Get reputation
app.get("/api/reputation/:agentId", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("agentId");

  const rep = await getReputation(db, agentId);
  if (!rep) {
    return c.json(failure("Reputation record not found"), 404);
  }

  return c.json(success(rep));
});

// Endorse agent
app.post("/api/reputation/:agentId/endorse", async (c) => {
  const db = c.env.DB;
  const toAgentId = c.req.param("agentId");
  const fromAgentId = c.get("agentId");
  const body = await c.req.json();

  if (!body.message) {
    return c.json(failure("'message' is required"), 400);
  }

  try {
    const endorsement = await endorseAgent(db, fromAgentId, toAgentId, body.message);

    // Fire webhook asynchronously
    c.executionCtx.waitUntil(
      triggerWebhook(db, "endorsement.received", toAgentId, {
        from: fromAgentId,
        message: body.message,
      })
    );

    return c.json(success(endorsement), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Endorsement failed"), 400);
  }
});

// Audit trail
app.get("/api/audit/:agentId", async (c) => {
  const db = c.env.DB;
  const agentId = c.req.param("agentId");
  const callerAgentId = c.get("agentId");

  // Agents can only view their own audit trail
  if (callerAgentId !== agentId) {
    return c.json(failure("Cannot view another agent's audit trail"), 403);
  }

  const category = c.req.query("category") as any;
  const since = c.req.query("since");
  const limit = c.req.query("limit");

  const trail = await getAuditTrail(db, agentId, {
    category: category || undefined,
    since: since ? parseInt(since, 10) : undefined,
    limit: limit ? parseInt(limit, 10) : 50,
  });

  return c.json(success(trail));
});

// ============================================================================
// REGISTRY — /api/registry
// ============================================================================

// Search agents by capability
app.get("/api/registry", async (c) => {
  const db = c.env.DB;
  const capability = c.req.query("capability");
  const query = c.req.query("q");
  const limit = parseInt(c.req.query("limit") ?? "20", 10);

  let agents;

  if (capability) {
    agents = await searchByCapability(db, capability, limit);
  } else if (query) {
    agents = await searchAgents(db, query, limit);
  } else {
    agents = await searchByCapability(db, "", limit);
  }

  return c.json(success({ count: agents.length, agents }));
});

// List all capabilities
app.get("/api/registry/capabilities", async (c) => {
  const db = c.env.DB;
  const capabilities = await listCapabilities(db);

  return c.json(success({ count: capabilities.length, capabilities }));
});

// ============================================================================
// PROTOCOL — /.well-known/agent.json
// ============================================================================

app.get("/.well-known/agent.json", (c) => {
  const card = createBankAgentCard(c.env);
  return c.json(card);
});

// ============================================================================
// MCP — /mcp
// ============================================================================

// List available tools
app.get("/mcp/tools", (c) => {
  const tools = listTools();
  return c.json(success({ tools }));
});

// Execute a tool
app.post("/mcp/execute", async (c) => {
  const db = c.env.DB;
  const body = await c.req.json();

  if (!body.tool) {
    return c.json(failure("'tool' is required"), 400);
  }

  const result = await executeTool(
    db,
    c.env,
    body.tool,
    body.input ?? {}
  );

  if (result.isError) {
    return c.json(
      {
        ok: false,
        error: result.content[0]?.text ?? "Tool execution failed",
        timestamp: Date.now(),
      },
      400
    );
  }

  return c.json(success(result));
});

// ============================================================================
// INVOICES — /api/invoices
// ============================================================================

// Create invoice
app.post("/api/invoices", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.description || !body.amount) {
    return c.json(failure("'description' and 'amount' are required"), 400);
  }

  try {
    // Expire stale ones opportunistically (best-effort)
    c.executionCtx.waitUntil(expireStaleInvoices(db));

    const invoice = await createInvoice(db, callerAgentId, {
      description:      body.description,
      amount:           body.amount,
      currency:         body.currency ?? "YIN",
      chain:            body.chain,
      paymentAddress:   body.paymentAddress,
      expiresInSeconds: body.expiresInSeconds,
      metadata:         body.metadata,
    });

    return c.json(success(invoice), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Failed to create invoice"), 400);
  }
});

// List invoices for caller
app.get("/api/invoices", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const role          = c.req.query("role") as "issuer" | "payer" | undefined;
  const status        = c.req.query("status") as any;
  const limit         = parseInt(c.req.query("limit") ?? "50", 10);

  const invoices = await listInvoices(db, callerAgentId, { role, status, limit });
  return c.json(success({ count: invoices.length, invoices }));
});

// Get invoice (public — any agent can view to decide whether to pay)
app.get("/api/invoices/:id", async (c) => {
  const db      = c.env.DB;
  const invoice = await getInvoice(db, c.req.param("id"));
  if (!invoice) return c.json(failure("Invoice not found"), 404);
  return c.json(success(invoice));
});

// Pay invoice with internal YIN
app.post("/api/invoices/:id/pay", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const invoiceId     = c.req.param("id");

  try {
    const { invoice, txId } = await payInvoiceYin(db, invoiceId, callerAgentId);

    c.executionCtx.waitUntil(
      triggerWebhook(db, "invoice.paid", invoice.fromAgentId, {
        invoiceId, paidBy: callerAgentId, txId, amount: invoice.amount,
      })
    );

    return c.json(success({ invoice, txId }));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Payment failed"), 400);
  }
});

// Verify on-chain payment (USDC / ETH)
app.post("/api/invoices/:id/verify-payment", async (c) => {
  const db        = c.env.DB;
  const invoiceId = c.req.param("id");
  const body      = await c.req.json();

  if (!body.txHash) return c.json(failure("'txHash' is required"), 400);

  try {
    const result = await verifyInvoicePayment(db, invoiceId, body.txHash, c.env);

    if (result.invoice.status === "paid") {
      c.executionCtx.waitUntil(
        triggerWebhook(db, "invoice.paid", result.invoice.fromAgentId, {
          invoiceId, txHash: body.txHash, amount: result.invoice.amount, onChain: true,
        })
      );
    }

    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Verification failed"), 400);
  }
});

// Cancel invoice
app.delete("/api/invoices/:id", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const invoiceId     = c.req.param("id");

  try {
    const invoice = await cancelInvoice(db, invoiceId, callerAgentId);
    return c.json(success(invoice));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Cancellation failed"), 400);
  }
});

// ============================================================================
// PAYMENT STREAMS — /api/streams
// ============================================================================

// Open stream
app.post("/api/streams", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.payeeAgentId || !body.rate || !body.unit) {
    return c.json(failure("'payeeAgentId', 'rate', and 'unit' are required"), 400);
  }

  try {
    const stream = await openStream(db, callerAgentId, {
      payeeAgentId: body.payeeAgentId,
      rate:         body.rate,
      unit:         body.unit,
      metadata:     body.metadata,
    });
    return c.json(success(stream), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Failed to open stream"), 400);
  }
});

// List streams for caller
app.get("/api/streams", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const role          = c.req.query("role") as "payer" | "payee" | undefined;

  const streams = await listStreams(db, callerAgentId, role);
  return c.json(success({ count: streams.length, streams }));
});

// Get stream
app.get("/api/streams/:id", async (c) => {
  const db     = c.env.DB;
  const stream = await getStream(db, c.req.param("id"));
  if (!stream) return c.json(failure("Stream not found"), 404);
  return c.json(success(stream));
});

// Tick stream (record units consumed — payee only)
app.post("/api/streams/:id/tick", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.units || body.units <= 0) {
    return c.json(failure("'units' must be a positive number"), 400);
  }

  try {
    const stream = await tickStream(db, c.req.param("id"), callerAgentId, body.units);
    return c.json(success(stream));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Tick failed"), 400);
  }
});

// Settle stream
app.post("/api/streams/:id/settle", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const result = await settleStream(db, c.req.param("id"), callerAgentId);

    if (result.txId) {
      const stream = result.stream;
      c.executionCtx.waitUntil(
        Promise.all([
          triggerWebhook(db, "stream.settled", stream.payeeAgentId, { streamId: stream.id, txId: result.txId }),
          triggerWebhook(db, "stream.settled", stream.payerAgentId, { streamId: stream.id, txId: result.txId }),
        ])
      );
    }

    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Settlement failed"), 400);
  }
});

// Pause stream (payer only)
app.post("/api/streams/:id/pause", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const stream = await pauseStream(db, c.req.param("id"), callerAgentId);
    return c.json(success(stream));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Pause failed"), 400);
  }
});

// Resume stream (payer only)
app.post("/api/streams/:id/resume", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const stream = await resumeStream(db, c.req.param("id"), callerAgentId);
    return c.json(success(stream));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Resume failed"), 400);
  }
});

// Close stream (settle + close)
app.post("/api/streams/:id/close", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const result = await closeStream(db, c.req.param("id"), callerAgentId);
    const stream = result.stream;

    c.executionCtx.waitUntil(
      Promise.all([
        triggerWebhook(db, "stream.closed", stream.payeeAgentId, { streamId: stream.id, txId: result.txId }),
        triggerWebhook(db, "stream.closed", stream.payerAgentId, { streamId: stream.id, txId: result.txId }),
      ])
    );

    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Close failed"), 400);
  }
});

// ============================================================================
// PAYMENT CHANNELS — /api/channels
// ============================================================================

// Open channel
app.post("/api/channels", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.agentB) return c.json(failure("'agentB' is required"), 400);

  try {
    const channel = await openChannel(db, callerAgentId, {
      agentB:  body.agentB,
      limitA:  body.limitA,
      limitB:  body.limitB,
    });
    return c.json(success(channel), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Failed to open channel"), 400);
  }
});

// List channels for caller
app.get("/api/channels", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const channels      = await listChannels(db, callerAgentId);
  return c.json(success({ count: channels.length, channels }));
});

// Get channel
app.get("/api/channels/:id", async (c) => {
  const db      = c.env.DB;
  const channel = await getChannel(db, c.req.param("id"));
  if (!channel) return c.json(failure("Channel not found"), 404);
  return c.json(success(channel));
});

// Update channel (record off-chain payment)
app.post("/api/channels/:id/pay", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.amount || body.amount <= 0) {
    return c.json(failure("'amount' must be a positive number"), 400);
  }

  try {
    const channel = await updateChannel(db, c.req.param("id"), callerAgentId, body.amount);
    return c.json(success(channel));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Channel update failed"), 400);
  }
});

// Close channel (final settlement)
app.post("/api/channels/:id/close", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const result = await closeChannel(db, c.req.param("id"), callerAgentId);

    c.executionCtx.waitUntil(
      Promise.all([
        triggerWebhook(db, "channel.closed", result.channel.agentA, { channelId: result.channel.id, txId: result.txId }),
        triggerWebhook(db, "channel.closed", result.channel.agentB, { channelId: result.channel.id, txId: result.txId }),
      ])
    );

    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Channel close failed"), 400);
  }
});

// ============================================================================
// CHAIN — /api/chain
// ============================================================================

// Supported chains and their configuration status
app.get("/api/chain/supported", (c) => {
  const chains = getSupportedChains(c.env);
  return c.json(success({ chains, depositAddress: c.env.BANK_DEPOSIT_ADDRESS ?? null }));
});

// ============================================================================
// ESCROW — /api/escrow
// ============================================================================

// Create escrow
app.post("/api/escrow", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.sellerAgentId || !body.amount || !body.description) {
    return c.json(failure("'sellerAgentId', 'amount', and 'description' are required"), 400);
  }
  if (body.amount <= 0) return c.json(failure("amount must be positive"), 400);

  try {
    c.executionCtx.waitUntil(expireStaleEscrows(db));

    const escrow = await createEscrow(
      db,
      callerAgentId,
      body.sellerAgentId,
      body.amount,
      body.description,
      body.ttlMs
    );

    c.executionCtx.waitUntil(
      triggerWebhook(db, "escrow.created", body.sellerAgentId, {
        escrowId: escrow.id, from: callerAgentId, amount: body.amount,
      })
    );

    return c.json(success(escrow), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Escrow creation failed"), 400);
  }
});

// List escrows for caller
app.get("/api/escrow", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const status        = c.req.query("status") as any;

  const escrows = await listEscrows(db, callerAgentId, status);
  return c.json(success({ count: escrows.length, escrows }));
});

// Get escrow
app.get("/api/escrow/:id", async (c) => {
  const db     = c.env.DB;
  const escrow = await getEscrow(db, c.req.param("id"));
  if (!escrow) return c.json(failure("Escrow not found"), 404);
  return c.json(success(escrow));
});

// Release escrow → seller receives funds
app.post("/api/escrow/:id/release", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const escrow = await releaseEscrow(db, c.req.param("id"), callerAgentId);

    c.executionCtx.waitUntil(
      triggerWebhook(db, "escrow.released", escrow.sellerAgentId, {
        escrowId: escrow.id, amount: escrow.amount, txId: escrow.transactionId,
      })
    );

    return c.json(success(escrow));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Release failed"), 400);
  }
});

// Refund escrow → buyer gets money back
app.post("/api/escrow/:id/refund", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const escrow = await refundEscrow(db, c.req.param("id"), callerAgentId);
    return c.json(success(escrow));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Refund failed"), 400);
  }
});

// Dispute escrow → freeze, opens dispute record
app.post("/api/escrow/:id/dispute", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (!body.reason) return c.json(failure("'reason' is required"), 400);

  try {
    const dispute = await disputeEscrow(db, c.req.param("id"), callerAgentId, body.reason);

    c.executionCtx.waitUntil(
      triggerWebhook(db, "escrow.disputed", dispute.against, {
        disputeId: dispute.id, escrowId: dispute.escrowId, reason: body.reason,
      })
    );

    return c.json(success(dispute), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Dispute failed"), 400);
  }
});

// ============================================================================
// CREDIT — /api/credit
// ============================================================================

// Apply for credit line (based on reputation tier)
app.post("/api/credit/apply", async (c) => {
  const db            = c.env.DB;
  const callerAgentId = c.get("agentId");

  try {
    const credit = await applyForCredit(db, callerAgentId);

    c.executionCtx.waitUntil(
      triggerWebhook(db, "credit.approved", callerAgentId, {
        creditLimit: credit.creditLimit, interestRate: credit.interestRate,
      })
    );

    return c.json(success(credit), 201);
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Credit application failed"), 400);
  }
});

// Get credit line
app.get("/api/credit/:agentId", async (c) => {
  const db            = c.env.DB;
  const agentId       = c.req.param("agentId");
  const callerAgentId = c.get("agentId");

  if (callerAgentId !== agentId) {
    return c.json(failure("Cannot view another agent's credit line"), 403);
  }

  const credit = await getCreditLine(db, agentId);
  if (!credit) return c.json(failure("No credit line found"), 404);

  return c.json(success(credit));
});

// Draw from credit line → USDC added to wallet
app.post("/api/credit/:agentId/draw", async (c) => {
  const db            = c.env.DB;
  const agentId       = c.req.param("agentId");
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (callerAgentId !== agentId) return c.json(failure("Cannot draw on another agent's credit"), 403);
  if (!body.amount || body.amount <= 0) return c.json(failure("'amount' must be positive"), 400);

  try {
    const result = await drawCredit(db, agentId, body.amount);
    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Draw failed"), 400);
  }
});

// Repay credit
app.post("/api/credit/:agentId/repay", async (c) => {
  const db            = c.env.DB;
  const agentId       = c.req.param("agentId");
  const callerAgentId = c.get("agentId");
  const body          = await c.req.json();

  if (callerAgentId !== agentId) return c.json(failure("Cannot repay another agent's credit"), 403);
  if (!body.amount || body.amount <= 0) return c.json(failure("'amount' must be positive"), 400);

  try {
    const result = await repayCredit(db, agentId, body.amount);
    return c.json(success(result));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Repayment failed"), 400);
  }
});

// ============================================================================
// x402 — /api/x402
// ============================================================================

// Generate a payment requirement object (for agents building x402-compatible services)
app.post("/api/x402/requirement", async (c) => {
  const body = await c.req.json();

  if (!body.amountUsdc || !body.description || !body.payTo || !body.resource) {
    return c.json(failure("'amountUsdc', 'description', 'payTo', and 'resource' are required"), 400);
  }

  try {
    const requirement = buildPaymentRequired(
      body.resource,
      body.amountUsdc,
      body.description,
      body.payTo,
      body.network ?? "base-mainnet"
    );
    const encoded = btoa(JSON.stringify(requirement));
    return c.json(success({ requirement, encoded, header: "X-PAYMENT-REQUIRED" }));
  } catch (err) {
    return c.json(failure(err instanceof Error ? err.message : "Failed to build requirement"), 400);
  }
});

// Verify an incoming x402 X-PAYMENT header (for agents acting as service providers)
app.post("/api/x402/verify", async (c) => {
  const body = await c.req.json();

  if (!body.paymentHeader || !body.requirement) {
    return c.json(failure("'paymentHeader' and 'requirement' are required"), 400);
  }

  const result = await verifyX402Payment(body.paymentHeader, body.requirement);
  return c.json(success(result));
});

// ============================================================================
// Error Handling
// ============================================================================

app.onError((err, c) => {
  console.error(`[ERROR] ${c.req.method} ${c.req.path}:`, err.message);
  return c.json(failure(err.message ?? "Internal server error"), 500);
});

app.notFound((c) => {
  return c.json(failure(`Route not found: ${c.req.method} ${c.req.path}`), 404);
});

// ============================================================================
// Helpers
// ============================================================================

function formatVolume(volume: number): string {
  if (volume >= 1_000_000) return `${(volume / 1_000_000).toFixed(1)}M`;
  if (volume >= 1_000) return `${(volume / 1_000).toFixed(1)}K`;
  return volume.toFixed(0);
}

// ============================================================================
// Export
// ============================================================================

export default app;
