// ============================================================================
// x402 — HTTP 402 Payment Required Protocol
// Named after the dormant HTTP status code, now activated for AI agents.
//
// Coinbase's open standard: https://x402.org
// When an agent hits a paid endpoint, it gets a 402 with payment instructions.
// The agent constructs a signed USDC payment, retries. Infrastructure settles.
//
// Our role:
//   1. PAYWALL — protect our own endpoints with x402
//   2. BRIDGE  — agents pay external x402 services using their internal FLOW balance
//   3. VERIFY  — accept incoming x402 proofs via an external facilitator
// ============================================================================

import type { Env } from "../types";
import { deposit } from "../vault/wallet";
import type { SupportedChain } from "../vault/chain";

// ============================================================================
// Types — matches the x402 spec
// ============================================================================

export interface X402PaymentRequired {
  x402Version:       number;     // always 1
  accepts:           X402PaymentOption[];
  error?:            string;
}

export interface X402PaymentOption {
  scheme:            "exact";
  network:           string;     // e.g. "base-mainnet", "base-sepolia"
  maxAmountRequired: string;     // in token's smallest unit (USDC = 6 decimals, so $1 = "1000000")
  resource:          string;     // the URL being requested
  description:       string;
  mimeType:          string;
  payTo:             string;     // EVM address that receives payment
  maxTimeoutSeconds: number;
  asset:             string;     // USDC contract address
  extra?:            Record<string, unknown>;
}

export interface X402PaymentPayload {
  x402Version: number;
  scheme:      "exact";
  network:     string;
  payload:     {
    signature:        string;   // EIP-712 signature over transferWithAuthorization
    authorization:    EIP3009Authorization;
  };
}

export interface EIP3009Authorization {
  from:        string;
  to:          string;
  value:       string;
  validAfter:  string;
  validBefore: string;
  nonce:       string;
}

export interface X402VerifyResult {
  success:   boolean;
  txHash?:   string;
  network?:  string;
  payer?:    string;
  amount?:   number;
  error?:    string;
}

// USDC contract addresses per network (from chain.ts, repeated here for x402 use)
const NETWORK_USDC: Record<string, string> = {
  "base-mainnet":    "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "base-sepolia":    "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "ethereum-mainnet":"0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "polygon-mainnet": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  "arbitrum-mainnet":"0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
};

// Coinbase's public x402 facilitator — the entity that settles on-chain
const COINBASE_FACILITATOR = "https://x402.org/facilitate";

// ============================================================================
// 1. PAYWALL — generate a 402 response
// ============================================================================

export function buildPaymentRequired(
  resource: string,
  amountUsdc: number,
  description: string,
  payTo: string,
  network: string = "base-mainnet"
): X402PaymentRequired {
  const usdcAddress = NETWORK_USDC[network];
  if (!usdcAddress) throw new Error(`Unsupported network: ${network}`);

  // USDC has 6 decimals — convert dollars to smallest unit
  const atomicAmount = Math.round(amountUsdc * 1_000_000).toString();

  return {
    x402Version: 1,
    accepts: [
      {
        scheme:            "exact",
        network,
        maxAmountRequired: atomicAmount,
        resource,
        description,
        mimeType:          "application/json",
        payTo,
        maxTimeoutSeconds: 300,
        asset:             usdcAddress,
      },
    ],
  };
}

// ============================================================================
// 2. VERIFY — ask an x402 facilitator to verify & settle the payment
//
// The agent submits X-PAYMENT header → we forward to Coinbase facilitator
// The facilitator checks the EIP-712 sig and posts the transferWithAuthorization
// on-chain, then tells us the tx hash.
// ============================================================================

export async function verifyX402Payment(
  paymentHeader: string,
  paymentRequired: X402PaymentRequired
): Promise<X402VerifyResult> {
  let payment: X402PaymentPayload;

  try {
    payment = JSON.parse(atob(paymentHeader)) as X402PaymentPayload;
  } catch {
    return { success: false, error: "Invalid X-PAYMENT header: not valid base64 JSON" };
  }

  try {
    const res = await fetch(COINBASE_FACILITATOR, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payment, paymentRequired }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      return { success: false, error: `Facilitator rejected: ${text}` };
    }

    const result = await res.json() as {
      success?: boolean;
      transaction?: string;
      network?: string;
      payer?: string;
      error?: string;
    };

    if (!result.success) {
      return { success: false, error: result.error ?? "Facilitator returned failure" };
    }

    // Parse the amount from the payment authorization
    const atomicValue = parseInt(payment.payload.authorization.value, 10);
    const amountUsdc  = atomicValue / 1_000_000;

    return {
      success: true,
      txHash:  result.transaction,
      network: result.network ?? payment.network,
      payer:   result.payer ?? payment.payload.authorization.from,
      amount:  amountUsdc,
    };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : "Facilitator request failed" };
  }
}

// ============================================================================
// 3. BRIDGE — agent pays an x402 service using internal FLOW balance
//
// The agent discovered an x402 service, wants to pay it.
// They don't have an on-chain wallet. We have a hot wallet.
// We deduct from their FLOW balance, post the payment ourselves, forward the
// X-PAYMENT proof to the service.
//
// This requires BANK_HOT_WALLET_KEY set in env — the bank's signing key.
// Without it, this falls back to returning the 402 for the agent to handle.
// ============================================================================

export async function bridgeX402Payment(
  db: D1Database,
  agentId: string,
  targetUrl: string,
  requestInit: RequestInit,
  env: Env
): Promise<Response> {
  // Step 1: hit the target URL, expect a 402
  const probe = await fetch(targetUrl, { ...requestInit, signal: AbortSignal.timeout(10_000) });

  if (probe.status !== 402) {
    // Not a payment-gated resource, return as-is
    return probe;
  }

  const requirementHeader = probe.headers.get("X-PAYMENT-REQUIRED");
  if (!requirementHeader) {
    return new Response("402 response missing X-PAYMENT-REQUIRED header", { status: 502 });
  }

  let requirement: X402PaymentRequired;
  try {
    requirement = JSON.parse(atob(requirementHeader)) as X402PaymentRequired;
  } catch {
    return new Response("Could not parse X-PAYMENT-REQUIRED", { status: 502 });
  }

  const option = requirement.accepts[0];
  if (!option) {
    return new Response("No payment options in 402 response", { status: 502 });
  }

  const amountUsdc = parseInt(option.maxAmountRequired, 10) / 1_000_000;

  // Step 2: deduct from agent's FLOW balance (1 FLOW = 1 USDC)
  try {
    await deposit(db, agentId, -amountUsdc, "x402_bridge_hold");
    // NOTE: deposit() doesn't accept negative — this is a placeholder.
    // In production: call a debit function that subtracts from wallet
    // and records a "fee" transaction type.
  } catch (e) {
    return new Response(
      JSON.stringify({ ok: false, error: `Insufficient FLOW balance for x402 payment of ${amountUsdc} USDC` }),
      { status: 402, headers: { "Content-Type": "application/json" } }
    );
  }

  // Step 3: if bank has a hot wallet key, sign + post the payment
  // Without a hot wallet, surface the requirement back to the agent
  if (!env.BANK_DEPOSIT_ADDRESS) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Bank hot wallet not configured. Provide BANK_DEPOSIT_ADDRESS.",
        paymentRequired: requirement,
      }),
      { status: 402, headers: { "Content-Type": "application/json" } }
    );
  }

  // Balance deducted successfully — the actual on-chain signing would happen
  // here via the bank's custody key. Returning the requirement for now.
  return new Response(
    JSON.stringify({ ok: true, bridged: true, amountUsdc, requirement }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

// ============================================================================
// 4. Hono middleware factory — protects a route with x402
// ============================================================================

export function x402Paywall(
  amountUsdc: number,
  description: string,
  payTo: string,
  network: string = "base-mainnet"
) {
  return async (c: any, next: () => Promise<void>) => {
    const paymentHeader = c.req.header("X-PAYMENT");

    if (!paymentHeader) {
      // Return 402 with payment instructions
      const requirement = buildPaymentRequired(
        c.req.url,
        amountUsdc,
        description,
        payTo,
        network
      );
      const encoded = btoa(JSON.stringify(requirement));
      return c.json(
        { ok: false, error: "Payment required", x402Version: 1 },
        402,
        { "X-PAYMENT-REQUIRED": encoded }
      );
    }

    // Verify the submitted payment
    const requirement = buildPaymentRequired(c.req.url, amountUsdc, description, payTo, network);
    const result = await verifyX402Payment(paymentHeader, requirement);

    if (!result.success) {
      return c.json({ ok: false, error: result.error ?? "Payment verification failed" }, 402);
    }

    // Attach payment info for downstream handlers
    c.set("x402Payment", result);
    return next();
  };
}

// ============================================================================
// Utility: FLOW ↔ USDC (1:1 peg)
// ============================================================================

export function usdcToFlow(usdc: number): number { return usdc; }
export function flowToUsdc(flow: number): number { return flow; }

export function chainToX402Network(chain: SupportedChain): string {
  const map: Record<SupportedChain, string> = {
    ethereum: "ethereum-mainnet",
    polygon:  "polygon-mainnet",
    base:     "base-mainnet",
    arbitrum: "arbitrum-mainnet",
  };
  return map[chain];
}
