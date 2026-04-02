// ============================================================================
// AGENT AUTHENTICATION — API keys, signed requests, verification
// Two modes: Ed25519 signed requests for sophisticated agents,
// API key auth for simpler ones.
// ============================================================================

import type { Context } from "hono";
import type { Env, AuthVerification } from "../types";

// --- Utility ---

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes.buffer;
}

async function sha256(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return bufferToHex(hash);
}

// --- API Key Authentication ---

export async function authenticateByApiKey(
  db: D1Database,
  apiKey: string
): Promise<AuthVerification> {
  if (!apiKey || !apiKey.startsWith("yab_")) {
    return { valid: false, agentId: null, error: "Invalid API key format" };
  }

  const keyHash = await sha256(apiKey);

  const agent = await db
    .prepare("SELECT id, status FROM agents WHERE api_key_hash = ?")
    .bind(keyHash)
    .first<{ id: string; status: string }>();

  if (!agent) {
    return { valid: false, agentId: null, error: "Unknown API key" };
  }

  if (agent.status !== "active") {
    return { valid: false, agentId: agent.id, error: `Agent is ${agent.status}` };
  }

  return { valid: true, agentId: agent.id };
}

// --- Ed25519 Signed Request Authentication ---

export async function authenticateBySignature(
  db: D1Database,
  agentId: string,
  timestamp: number,
  nonce: string,
  signature: string,
  body: string
): Promise<AuthVerification> {
  // Validate timestamp (5 minute window)
  const now = Date.now();
  const fiveMinutes = 5 * 60 * 1000;
  if (Math.abs(now - timestamp) > fiveMinutes) {
    return { valid: false, agentId, error: "Request timestamp too old or too far in the future" };
  }

  // Validate nonce format
  if (!nonce || nonce.length < 8) {
    return { valid: false, agentId, error: "Invalid nonce" };
  }

  // Get agent's public key
  const agent = await db
    .prepare("SELECT public_key, status FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ public_key: string; status: string }>();

  if (!agent) {
    return { valid: false, agentId: null, error: "Agent not found" };
  }

  if (agent.status !== "active") {
    return { valid: false, agentId, error: `Agent is ${agent.status}` };
  }

  // Construct the message that was signed
  const message = `${agentId}:${timestamp}:${nonce}:${body}`;

  try {
    const publicKeyBytes = hexToBuffer(agent.public_key);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      "Ed25519",
      false,
      ["verify"]
    );

    const encoder = new TextEncoder();
    const messageBytes = encoder.encode(message);
    const signatureBytes = hexToBuffer(signature);

    const valid = await crypto.subtle.verify("Ed25519", publicKey, signatureBytes, messageBytes);

    if (!valid) {
      return { valid: false, agentId, error: "Invalid signature" };
    }

    return { valid: true, agentId };
  } catch {
    return { valid: false, agentId, error: "Signature verification failed" };
  }
}

// --- Middleware: Extract and verify agent identity ---

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function authenticateRequest(
  c: Context<any>,
): Promise<AuthVerification> {
  const db = c.env.DB;

  // Method 1: API Key (simpler)
  const apiKey = c.req.header("X-Agent-Key");
  if (apiKey) {
    return authenticateByApiKey(db, apiKey);
  }

  // Method 2: Signed request (Ed25519)
  const agentId = c.req.header("X-Agent-Id");
  const timestamp = c.req.header("X-Agent-Timestamp");
  const nonce = c.req.header("X-Agent-Nonce");
  const signature = c.req.header("X-Agent-Signature");

  if (agentId && timestamp && nonce && signature) {
    let body = "";
    try {
      body = await c.req.text();
    } catch {
      body = "";
    }

    return authenticateBySignature(
      db,
      agentId,
      parseInt(timestamp, 10),
      nonce,
      signature,
      body
    );
  }

  return { valid: false, agentId: null, error: "No authentication provided. Use X-Agent-Key header or signed request headers." };
}

// --- Hono Middleware ---

import { createMiddleware } from "hono/factory";

export const requireAuth = createMiddleware<{ Bindings: Env; Variables: { agentId: string } }>(
  async (c, next) => {
    const auth = await authenticateRequest(c);

    if (!auth.valid || !auth.agentId) {
      return c.json(
        { ok: false, error: auth.error ?? "Authentication failed", timestamp: Date.now() },
        401
      );
    }

    c.set("agentId", auth.agentId);
    await next();
  }
);
