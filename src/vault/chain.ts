// ============================================================================
// CHAIN — On-Chain Verification via JSON-RPC
// Pure fetch(), zero dependencies. Connects internal YIN economy to real crypto.
// Supports Ethereum-compatible chains: Ethereum, Polygon, Base, Arbitrum.
// ============================================================================

import type { Env } from "../types";

export type SupportedChain = "ethereum" | "polygon" | "base" | "arbitrum";

// USDC contract addresses (mainnet, native USDC — not bridged)
export const USDC_CONTRACTS: Record<SupportedChain, string> = {
  ethereum: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  polygon:  "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  base:     "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  arbitrum: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
};

// keccak256("Transfer(address,address,uint256)") — a permanent ERC-20 constant
const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const USDC_DECIMALS = 6;
const ETH_DECIMALS  = 18;

// ============================================================================
// Types
// ============================================================================

export interface TxVerification {
  valid: boolean;
  chain: SupportedChain;
  txHash: string;
  from: string;
  to: string;
  amount: number;
  token: "USDC" | "ETH";
  blockNumber: number;
  confirmed: boolean;
  error?: string;
}

export interface ChainInfo {
  chain: SupportedChain;
  name: string;
  nativeToken: string;
  usdcAddress: string;
  configured: boolean;
}

// ============================================================================
// Internal RPC helpers
// ============================================================================

function getRpcUrl(chain: SupportedChain, env: Env): string | null {
  switch (chain) {
    case "ethereum": return env.ETH_RPC_URL ?? null;
    case "polygon":  return env.POLYGON_RPC_URL ?? null;
    case "base":     return env.BASE_RPC_URL ?? null;
    case "arbitrum": return env.ARBITRUM_RPC_URL ?? null;
  }
}

async function rpcCall<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);

  const json = await res.json() as { result?: T; error?: { message: string; code: number } };
  if (json.error) throw new Error(`RPC: ${json.error.message} (${json.error.code})`);

  return json.result as T;
}

// Decode a 32-byte topic into a checksummed-looking address (lowercase)
function topicToAddress(topic: string): string {
  // Topics are 0x + 64 hex chars; last 40 chars are the address
  return "0x" + topic.slice(-40).toLowerCase();
}

// ============================================================================
// Public: Verify USDC Transfer
// ============================================================================

export async function verifyUsdcTransfer(
  chain: SupportedChain,
  txHash: string,
  expectedTo: string,
  expectedAmountUsdc: number,
  env: Env
): Promise<TxVerification> {
  const rpcUrl = getRpcUrl(chain, env);

  if (!rpcUrl) {
    return err(chain, txHash, "USDC", `No RPC URL configured for '${chain}'. Set ${chain.toUpperCase().replace(/-/g, "_")}_RPC_URL in environment.`);
  }

  try {
    const receipt = await rpcCall<EthReceipt | null>(rpcUrl, "eth_getTransactionReceipt", [txHash]);

    if (!receipt) {
      return err(chain, txHash, "USDC", "Transaction not found or not yet mined");
    }

    const blockNumber = parseInt(receipt.blockNumber, 16);

    if (receipt.status !== "0x1") {
      return { valid: false, chain, txHash, from: "", to: "", amount: 0, token: "USDC", blockNumber, confirmed: true, error: "Transaction reverted on-chain" };
    }

    const usdcAddress = USDC_CONTRACTS[chain].toLowerCase();

    // Find the Transfer log from the USDC contract
    const log = receipt.logs.find(
      (l) =>
        l.address.toLowerCase() === usdcAddress &&
        l.topics[0] === ERC20_TRANSFER_TOPIC &&
        l.topics.length === 3
    );

    if (!log) {
      return { valid: false, chain, txHash, from: "", to: "", amount: 0, token: "USDC", blockNumber, confirmed: true, error: "No USDC Transfer event in this transaction" };
    }

    const from   = topicToAddress(log.topics[1]);
    const to     = topicToAddress(log.topics[2]);
    const amount = Number(BigInt(log.data)) / 10 ** USDC_DECIMALS;

    const toOk     = to === expectedTo.toLowerCase();
    const amountOk = Math.abs(amount - expectedAmountUsdc) < 0.000_001;

    return {
      valid: toOk && amountOk,
      chain, txHash, from, to, amount,
      token: "USDC", blockNumber, confirmed: true,
      error: !toOk
        ? `Payment sent to ${to}, expected ${expectedTo.toLowerCase()}`
        : !amountOk
        ? `Amount ${amount} USDC, expected ${expectedAmountUsdc} USDC`
        : undefined,
    };
  } catch (e) {
    return err(chain, txHash, "USDC", e instanceof Error ? e.message : "Verification failed");
  }
}

// ============================================================================
// Public: Verify ETH Transfer
// ============================================================================

export async function verifyEthTransfer(
  chain: SupportedChain,
  txHash: string,
  expectedTo: string,
  expectedAmountEth: number,
  env: Env
): Promise<TxVerification> {
  const rpcUrl = getRpcUrl(chain, env);

  if (!rpcUrl) {
    return err(chain, txHash, "ETH", `No RPC URL configured for '${chain}'`);
  }

  try {
    const [tx, receipt] = await Promise.all([
      rpcCall<EthTx | null>(rpcUrl, "eth_getTransactionByHash", [txHash]),
      rpcCall<EthReceipt | null>(rpcUrl, "eth_getTransactionReceipt", [txHash]),
    ]);

    if (!tx || !receipt) {
      return err(chain, txHash, "ETH", "Transaction not found");
    }

    const confirmed   = receipt.status === "0x1";
    const blockNumber = parseInt(receipt.blockNumber, 16);
    const from        = tx.from.toLowerCase();
    const to          = (tx.to ?? "").toLowerCase();
    const amount      = Number(BigInt(tx.value)) / 10 ** ETH_DECIMALS;

    const toOk     = to === expectedTo.toLowerCase();
    const amountOk = Math.abs(amount - expectedAmountEth) < 1e-12;

    return {
      valid: confirmed && toOk && amountOk,
      chain, txHash, from, to, amount,
      token: "ETH", blockNumber, confirmed,
      error: !confirmed ? "Transaction failed on-chain"
           : !toOk      ? `Sent to ${to}, expected ${expectedTo.toLowerCase()}`
           : !amountOk  ? `Amount ${amount} ETH, expected ${expectedAmountEth} ETH`
           : undefined,
    };
  } catch (e) {
    return err(chain, txHash, "ETH", e instanceof Error ? e.message : "Verification failed");
  }
}

// ============================================================================
// Public: Chain info
// ============================================================================

export function getSupportedChains(env: Env): ChainInfo[] {
  return [
    { chain: "ethereum", name: "Ethereum Mainnet", nativeToken: "ETH",  usdcAddress: USDC_CONTRACTS.ethereum, configured: !!env.ETH_RPC_URL },
    { chain: "polygon",  name: "Polygon PoS",      nativeToken: "MATIC", usdcAddress: USDC_CONTRACTS.polygon,  configured: !!env.POLYGON_RPC_URL },
    { chain: "base",     name: "Base",              nativeToken: "ETH",  usdcAddress: USDC_CONTRACTS.base,     configured: !!env.BASE_RPC_URL },
    { chain: "arbitrum", name: "Arbitrum One",      nativeToken: "ETH",  usdcAddress: USDC_CONTRACTS.arbitrum, configured: !!env.ARBITRUM_RPC_URL },
  ];
}

// ============================================================================
// Helpers
// ============================================================================

function err(chain: SupportedChain, txHash: string, token: "USDC" | "ETH", error: string): TxVerification {
  return { valid: false, chain, txHash, from: "", to: "", amount: 0, token, blockNumber: 0, confirmed: false, error };
}

interface EthLog {
  address: string;
  topics: string[];
  data: string;
}

interface EthReceipt {
  status: string;
  blockNumber: string;
  logs: EthLog[];
}

interface EthTx {
  from: string;
  to: string | null;
  value: string;
}
