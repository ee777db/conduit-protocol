// ============================================================================
// WEBHOOKS — Event notification system for the agent economy
// When something happens, the agents who care about it find out.
// ============================================================================

import type { WebhookSubscription, WebhookEvent } from "../types";

// --- ID Generation ---

function generateId(prefix: string): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = prefix;
  for (let i = 0; i < 20; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return bufferToHex(hash);
}

// --- Compute HMAC Signature for Webhook Payload ---

async function computeHmac(secret: string, payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return bufferToHex(signature);
}

// --- Register Webhook ---

export async function registerWebhook(
  db: D1Database,
  agentId: string,
  url: string,
  events: WebhookEvent[]
): Promise<{ subscriptions: WebhookSubscription[]; secret: string }> {
  // Validate URL
  try {
    new URL(url);
  } catch {
    throw new Error("Invalid webhook URL");
  }

  if (events.length === 0) {
    throw new Error("At least one event type is required");
  }

  // Verify agent exists
  const agent = await db
    .prepare("SELECT id FROM agents WHERE id = ? AND status = 'active'")
    .bind(agentId)
    .first<{ id: string }>();

  if (!agent) {
    throw new Error("Agent not found or inactive");
  }

  const secret = generateSecret();
  const secretHash = await sha256(secret);
  const now = Date.now();
  const subscriptions: WebhookSubscription[] = [];

  // Create one subscription per event
  for (const event of events) {
    const id = generateId("wh_");

    await db
      .prepare(
        `INSERT INTO webhook_subscriptions (id, agent_id, event, url, secret_hash, active, created)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(agent_id, event) DO UPDATE SET url = ?, secret_hash = ?, active = 1, created = ?`
      )
      .bind(id, agentId, event, url, secretHash, now, url, secretHash, now)
      .run();

    subscriptions.push({
      id,
      agentId,
      event,
      url,
      secret: secretHash,
      active: true,
      created: now,
    });
  }

  return { subscriptions, secret };
}

// --- Unregister Webhook ---

export async function unregisterWebhook(
  db: D1Database,
  agentId: string,
  webhookId: string
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE webhook_subscriptions SET active = 0 WHERE id = ? AND agent_id = ?"
    )
    .bind(webhookId, agentId)
    .run();

  return result.meta.changes > 0;
}

// --- List Webhooks ---

export async function listWebhooks(
  db: D1Database,
  agentId: string
): Promise<WebhookSubscription[]> {
  const result = await db
    .prepare(
      "SELECT * FROM webhook_subscriptions WHERE agent_id = ? AND active = 1 ORDER BY created DESC"
    )
    .bind(agentId)
    .all<Record<string, unknown>>();

  return result.results.map(rowToWebhook);
}

// --- Trigger Webhook ---

export async function triggerWebhook(
  db: D1Database,
  event: WebhookEvent,
  agentId: string,
  payload: Record<string, unknown>
): Promise<{ sent: number; failed: number }> {
  // Find all active subscriptions for this event and agent
  const subscriptions = await db
    .prepare(
      "SELECT * FROM webhook_subscriptions WHERE event = ? AND agent_id = ? AND active = 1"
    )
    .bind(event, agentId)
    .all<Record<string, unknown>>();

  let sent = 0;
  let failed = 0;

  for (const row of subscriptions.results) {
    const sub = rowToWebhook(row);

    const body = JSON.stringify({
      event,
      agentId,
      timestamp: Date.now(),
      data: payload,
    });

    // Compute signature (using stored hash as part of the key derivation)
    const signature = await computeHmac(sub.secret, body);

    try {
      const response = await fetch(sub.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Event": event,
          "X-Webhook-Signature": signature,
          "X-Webhook-Timestamp": Date.now().toString(),
        },
        body,
        signal: AbortSignal.timeout(10000),
      });

      if (response.ok) {
        sent++;
      } else {
        failed++;
      }
    } catch {
      failed++;
    }
  }

  return { sent, failed };
}

// --- Trigger Webhook for Multiple Agents ---

export async function triggerWebhookForEvent(
  db: D1Database,
  event: WebhookEvent,
  agentIds: string[],
  payload: Record<string, unknown>
): Promise<{ sent: number; failed: number }> {
  let totalSent = 0;
  let totalFailed = 0;

  for (const agentId of agentIds) {
    const result = await triggerWebhook(db, event, agentId, payload);
    totalSent += result.sent;
    totalFailed += result.failed;
  }

  return { sent: totalSent, failed: totalFailed };
}

// --- Helper ---

function rowToWebhook(row: Record<string, unknown>): WebhookSubscription {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    event: row.event as WebhookEvent,
    url: row.url as string,
    secret: row.secret_hash as string,
    active: (row.active as number) === 1,
    created: row.created as number,
  };
}
