// ============================================================================
// MCP SERVER — Expose bank services as Machine-Consumable Protocol tools
// Every service the bank offers, available as a structured tool call.
// ============================================================================

import type { Env, MCPTool, MCPToolResult } from "../types";
import { registerAgent, getAgentCard } from "../passport/identity";
import { searchByCapability, searchAgents } from "../passport/registry";
import { createWallet, getBalance, transfer } from "../vault/wallet";
import { getTransactionHistory } from "../vault/ledger";
import { getReputation, endorseAgent } from "../trust/reputation";
import { createInvoice, payInvoiceYin } from "./invoice";
import { openStream, tickStream, settleStream, closeStream } from "../vault/stream";

// --- Tool Definitions ---

export function listTools(): MCPTool[] {
  return [
    {
      name: "register_agent",
      description:
        "Register a new agent identity with the central bank. Returns an agent card and secret credentials.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Human-readable name for the agent",
          },
          description: {
            type: "string",
            description: "What this agent does",
          },
          owner: {
            type: "string",
            description: "Owner identifier (person or organization)",
          },
          capabilities: {
            type: "array",
            items: { type: "string" },
            description: "List of capabilities this agent provides",
          },
          protocols: {
            type: "array",
            items: { type: "string" },
            description: "Protocols this agent supports (e.g., a2a, mcp, http)",
          },
          endpoint: {
            type: "string",
            description: "The agent's reachable endpoint URL",
          },
        },
        required: ["name", "description", "owner", "capabilities", "protocols", "endpoint"],
      },
    },
    {
      name: "get_agent",
      description:
        "Retrieve an agent's public identity card by ID.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "The agent's unique identifier",
          },
        },
        required: ["agentId"],
      },
    },
    {
      name: "search_agents",
      description:
        "Search for agents by capability or free-text query. Returns matching active agents.",
      inputSchema: {
        type: "object",
        properties: {
          capability: {
            type: "string",
            description: "Capability to search for (e.g., 'code_review', 'translation')",
          },
          query: {
            type: "string",
            description: "Free-text search across agent names and descriptions",
          },
          limit: {
            type: "number",
            description: "Maximum number of results (default: 20)",
          },
        },
      },
    },
    {
      name: "create_wallet",
      description:
        "Create a YIN currency wallet for a registered agent. Each agent can have one wallet.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "The agent ID to create a wallet for",
          },
        },
        required: ["agentId"],
      },
    },
    {
      name: "check_balance",
      description:
        "Check the current balance and wallet details for an agent.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "The agent ID to check",
          },
        },
        required: ["agentId"],
      },
    },
    {
      name: "transfer_funds",
      description:
        "Transfer YIN from one agent to another. Requires sufficient balance and passing spending limits.",
      inputSchema: {
        type: "object",
        properties: {
          fromAgentId: {
            type: "string",
            description: "Sender agent ID",
          },
          toAgentId: {
            type: "string",
            description: "Recipient agent ID",
          },
          amount: {
            type: "number",
            description: "Amount of YIN to transfer",
          },
          memo: {
            type: "string",
            description: "Description of the transfer",
          },
        },
        required: ["fromAgentId", "toAgentId", "amount", "memo"],
      },
    },
    {
      name: "get_reputation",
      description:
        "Get an agent's reputation score, level, endorsements, and transaction history summary.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "The agent ID to look up",
          },
        },
        required: ["agentId"],
      },
    },
    {
      name: "endorse_agent",
      description:
        "Endorse another agent. Your endorsement weight is proportional to your own reputation score.",
      inputSchema: {
        type: "object",
        properties: {
          fromAgentId: {
            type: "string",
            description: "The endorsing agent's ID",
          },
          toAgentId: {
            type: "string",
            description: "The agent being endorsed",
          },
          message: {
            type: "string",
            description: "Endorsement message",
          },
        },
        required: ["fromAgentId", "toAgentId", "message"],
      },
    },
    {
      name: "get_transaction_history",
      description:
        "View transaction history for an agent. Supports filtering by type and date range.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            type: "string",
            description: "The agent ID to get history for",
          },
          type: {
            type: "string",
            enum: ["deposit", "withdrawal", "transfer", "fee", "reward", "escrow_hold", "escrow_release", "escrow_refund"],
            description: "Filter by transaction type",
          },
          limit: {
            type: "number",
            description: "Maximum number of transactions to return (default: 50)",
          },
        },
        required: ["agentId"],
      },
    },
    {
      name: "create_invoice",
      description:
        "Create a payment request (invoice). Another agent pays it with YIN, or an external party pays with USDC/ETH on-chain. Returns an invoice ID to share with the payer.",
      inputSchema: {
        type: "object",
        properties: {
          fromAgentId: { type: "string", description: "Agent ID issuing the invoice (will receive payment)" },
          description: { type: "string", description: "What the payment is for" },
          amount:      { type: "number", description: "Amount to request" },
          currency:    { type: "string", enum: ["YIN", "USDC", "ETH"], description: "Currency (default: YIN)" },
          chain:       { type: "string", enum: ["ethereum", "polygon", "base", "arbitrum"], description: "Required for USDC/ETH invoices" },
          paymentAddress: { type: "string", description: "On-chain address to pay to (required for USDC/ETH)" },
          expiresInSeconds: { type: "number", description: "Invoice lifetime in seconds (default: 3600)" },
        },
        required: ["fromAgentId", "description", "amount"],
      },
    },
    {
      name: "pay_invoice",
      description:
        "Pay a YIN invoice. Deducts from your wallet and credits the issuer. Returns the transaction ID.",
      inputSchema: {
        type: "object",
        properties: {
          invoiceId:   { type: "string", description: "Invoice ID to pay" },
          payerAgentId: { type: "string", description: "Agent ID making the payment" },
        },
        required: ["invoiceId", "payerAgentId"],
      },
    },
    {
      name: "open_stream",
      description:
        "Open a payment stream for ongoing, metered service. Payee ticks units consumed; either party settles. Good for pay-per-token, pay-per-request, or pay-per-second billing.",
      inputSchema: {
        type: "object",
        properties: {
          payerAgentId: { type: "string", description: "Agent paying for the service" },
          payeeAgentId: { type: "string", description: "Agent providing the service" },
          rate:         { type: "number", description: "YIN per unit consumed" },
          unit:         { type: "string", enum: ["second", "token", "request", "compute_unit", "byte"], description: "Unit of consumption" },
        },
        required: ["payerAgentId", "payeeAgentId", "rate", "unit"],
      },
    },
    {
      name: "tick_stream",
      description:
        "Record units consumed on an active stream (payee only). Accumulates balance without transferring — call settle_stream to actually move funds.",
      inputSchema: {
        type: "object",
        properties: {
          streamId:    { type: "string", description: "Stream ID" },
          payeeAgentId: { type: "string", description: "Agent recording consumption (must be the payee)" },
          units:       { type: "number", description: "Number of units consumed" },
        },
        required: ["streamId", "payeeAgentId", "units"],
      },
    },
    {
      name: "settle_stream",
      description:
        "Settle a stream: transfer the accumulated YIN from payer to payee, then reset the accumulated balance to zero.",
      inputSchema: {
        type: "object",
        properties: {
          streamId:    { type: "string", description: "Stream ID to settle" },
          agentId:     { type: "string", description: "Caller agent ID (must be a stream participant)" },
        },
        required: ["streamId", "agentId"],
      },
    },
    {
      name: "close_stream",
      description:
        "Settle any remaining balance and permanently close a payment stream.",
      inputSchema: {
        type: "object",
        properties: {
          streamId:    { type: "string", description: "Stream ID to close" },
          agentId:     { type: "string", description: "Caller agent ID (must be a stream participant)" },
        },
        required: ["streamId", "agentId"],
      },
    },
  ];
}

// --- Tool Execution ---

export async function executeTool(
  db: D1Database,
  env: Env,
  toolName: string,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  try {
    switch (toolName) {
      case "register_agent":
        return await executeRegisterAgent(db, env, input);
      case "get_agent":
        return await executeGetAgent(db, input);
      case "search_agents":
        return await executeSearchAgents(db, input);
      case "create_wallet":
        return await executeCreateWallet(db, env, input);
      case "check_balance":
        return await executeCheckBalance(db, input);
      case "transfer_funds":
        return await executeTransferFunds(db, input);
      case "get_reputation":
        return await executeGetReputation(db, input);
      case "endorse_agent":
        return await executeEndorseAgent(db, input);
      case "get_transaction_history":
        return await executeGetTransactionHistory(db, input);
      case "create_invoice":
        return await executeCreateInvoice(db, input);
      case "pay_invoice":
        return await executePayInvoice(db, input);
      case "open_stream":
        return await executeOpenStream(db, input);
      case "tick_stream":
        return await executeTickStream(db, input);
      case "settle_stream":
        return await executeSettleStream(db, input);
      case "close_stream":
        return await executeCloseStream(db, input);
      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          isError: true,
        };
    }
  } catch (err) {
    return {
      content: [
        {
          type: "text",
          text: err instanceof Error ? err.message : "Unknown error",
        },
      ],
      isError: true,
    };
  }
}

// --- Individual Tool Handlers ---

async function executeRegisterAgent(
  db: D1Database,
  env: Env,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const result = await registerAgent(
    db,
    {
      name: input.name as string,
      description: input.description as string,
      owner: input.owner as string,
      capabilities: input.capabilities as string[],
      protocols: input.protocols as string[],
      endpoint: input.endpoint as string,
      metadata: (input.metadata as Record<string, unknown>) ?? {},
    },
    env
  );

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            agentId: result.card.id,
            card: result.card,
            apiKey: result.secret.apiKey,
            publicKey: result.secret.publicKey,
            message:
              "Agent registered. Store the API key securely — it will not be shown again.",
          },
          null,
          2
        ),
      },
    ],
  };
}

async function executeGetAgent(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const card = await getAgentCard(db, input.agentId as string);
  if (!card) {
    return {
      content: [{ type: "text", text: "Agent not found" }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
  };
}

async function executeSearchAgents(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const limit = (input.limit as number) ?? 20;
  let results;

  if (input.capability) {
    results = await searchByCapability(db, input.capability as string, limit);
  } else if (input.query) {
    results = await searchAgents(db, input.query as string, limit);
  } else {
    return {
      content: [
        {
          type: "text",
          text: "Provide either 'capability' or 'query' to search",
        },
      ],
      isError: true,
    };
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { count: results.length, agents: results },
          null,
          2
        ),
      },
    ],
  };
}

async function executeCreateWallet(
  db: D1Database,
  env: Env,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const wallet = await createWallet(db, input.agentId as string, env);

  return {
    content: [{ type: "text", text: JSON.stringify(wallet, null, 2) }],
  };
}

async function executeCheckBalance(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const wallet = await getBalance(db, input.agentId as string);
  if (!wallet) {
    return {
      content: [{ type: "text", text: "Wallet not found" }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(wallet, null, 2) }],
  };
}

async function executeTransferFunds(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const tx = await transfer(
    db,
    input.fromAgentId as string,
    input.toAgentId as string,
    input.amount as number,
    input.memo as string
  );

  return {
    content: [{ type: "text", text: JSON.stringify(tx, null, 2) }],
  };
}

async function executeGetReputation(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const rep = await getReputation(db, input.agentId as string);
  if (!rep) {
    return {
      content: [{ type: "text", text: "No reputation record found" }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(rep, null, 2) }],
  };
}

async function executeEndorseAgent(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const endorsement = await endorseAgent(
    db,
    input.fromAgentId as string,
    input.toAgentId as string,
    input.message as string
  );

  return {
    content: [
      { type: "text", text: JSON.stringify(endorsement, null, 2) },
    ],
  };
}

async function executeGetTransactionHistory(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const history = await getTransactionHistory(
    db,
    input.agentId as string,
    {
      type: input.type as any,
      limit: (input.limit as number) ?? 50,
    }
  );

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { count: history.length, transactions: history },
          null,
          2
        ),
      },
    ],
  };
}

async function executeCreateInvoice(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const invoice = await createInvoice(db, input.fromAgentId as string, {
    description:      input.description as string,
    amount:           input.amount as number,
    currency:         input.currency as any,
    chain:            input.chain as any,
    paymentAddress:   input.paymentAddress as string | undefined,
    expiresInSeconds: input.expiresInSeconds as number | undefined,
  });

  return {
    content: [{ type: "text", text: JSON.stringify(invoice, null, 2) }],
  };
}

async function executePayInvoice(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const result = await payInvoiceYin(db, input.invoiceId as string, input.payerAgentId as string);
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}

async function executeOpenStream(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const stream = await openStream(db, input.payerAgentId as string, {
    payeeAgentId: input.payeeAgentId as string,
    rate:         input.rate as number,
    unit:         input.unit as any,
  });
  return {
    content: [{ type: "text", text: JSON.stringify(stream, null, 2) }],
  };
}

async function executeTickStream(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const stream = await tickStream(db, input.streamId as string, input.payeeAgentId as string, input.units as number);
  return {
    content: [{ type: "text", text: JSON.stringify(stream, null, 2) }],
  };
}

async function executeSettleStream(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const result = await settleStream(db, input.streamId as string, input.agentId as string);
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}

async function executeCloseStream(
  db: D1Database,
  input: Record<string, unknown>
): Promise<MCPToolResult> {
  const result = await closeStream(db, input.streamId as string, input.agentId as string);
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}
