/**
 * Redis-backed OAuthStore Implementation
 *
 * Uses Redis for shared state across multiple pods.
 * Activated when REDIS_URL environment variable is set.
 *
 * Features:
 * - Native TTL for automatic expiry (no cleanup timers needed)
 * - Atomic GETDEL for consume-once operations (pending auth, PKCE)
 * - Optional AES-256-GCM encryption for session values (OAUTH_ENCRYPTION_KEY)
 */

import { Redis } from "ioredis";
import { createHash, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import type {
  OAuthStore,
  RegisteredClient,
  PendingAuthWithPKCE,
  StoredOAuthSession,
  StoredMcpSession,
  PkceForCodeData,
} from "./store.js";

// Key prefixes
const PREFIX = {
  client: "oauth:client:",
  // Sorted set of client_id -> expiry (ms). Gives a live count that drops as
  // registrations expire, which a plain INCR counter never did.
  clientIndex: "oauth:client:index",
  pending: "oauth:pending:",
  pkce: "oauth:pkce:",
  claimedCode: "oauth:claimed-code:",
  session: "oauth:session:",
  mcpSession: "mcp:session:",
} as const;

// TTLs in seconds
const PENDING_AUTH_TTL = 300; // 5 minutes
const PKCE_TTL = 300; // 5 minutes
const CLAIMED_CODE_TTL = 600; // Nestr codes live 5 minutes
// Sliding: every lookup resets it. MCP clients (claude.ai, Cowork, Cursor...)
// register once and reuse their client_id indefinitely, so a fixed short TTL
// strands them with "Unknown client_id" the next time they send a user through
// /oauth/authorize. Only a registration nobody has used for this long expires.
const CLIENT_TTL = 90 * 86400; // 90 days
const SESSION_REFRESH_TTL = 30 * 86400; // 30 days for sessions with refresh tokens
const MCP_SESSION_TTL = 7 * 86400; // 7 days — refreshed on every touch

// Encryption constants
const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;

function getEncryptionKey(): Buffer | null {
  if (!process.env.OAUTH_ENCRYPTION_KEY) return null;
  const key = Buffer.from(process.env.OAUTH_ENCRYPTION_KEY, "base64");
  if (key.length !== 32) {
    throw new Error("OAUTH_ENCRYPTION_KEY must be 32 bytes (256 bits) base64-encoded");
  }
  return key;
}

function encrypt(data: string, key: Buffer): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(data, "utf8", "base64");
  encrypted += cipher.final("base64");
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted}`;
}

function decrypt(encryptedData: string, key: Buffer): string {
  const parts = encryptedData.split(":");
  if (parts.length !== 3) throw new Error("Invalid encrypted data format");

  const iv = Buffer.from(parts[0], "base64");
  const authTag = Buffer.from(parts[1], "base64");
  const data = parts[2];

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(data, "base64", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

export class RedisStore implements OAuthStore {
  private redis: Redis;
  private encryptionKey: Buffer | null;

  constructor(redis: Redis) {
    this.redis = redis;
    this.encryptionKey = getEncryptionKey();
  }

  // ---- Helpers ----

  private serialize(data: unknown): string {
    const json = JSON.stringify(data);
    if (this.encryptionKey) return encrypt(json, this.encryptionKey);
    return json;
  }

  private deserialize<T>(raw: string): T {
    if (this.encryptionKey) {
      const json = decrypt(raw, this.encryptionKey);
      return JSON.parse(json);
    }
    return JSON.parse(raw);
  }

  // ---- Clients ----

  async registerClient(client: RegisteredClient): Promise<void> {
    const results = await this.redis
      .multi()
      .set(PREFIX.client + client.client_id, this.serialize(client), "EX", CLIENT_TTL)
      .zadd(PREFIX.clientIndex, Date.now() + CLIENT_TTL * 1000, client.client_id)
      .exec();
    // exec() reports a failed command as an [err, result] pair instead of
    // rejecting. Throw, so a client_id that was never stored is not handed out.
    const err = results?.find(([e]) => e)?.[0];
    if (err) throw err;
    console.log(`Registered OAuth client: ${client.client_id}`);
  }

  async getClient(clientId: string): Promise<RegisteredClient | undefined> {
    // GETEX resets the TTL, so a client in use never expires.
    const raw = await this.redis.getex(PREFIX.client + clientId, "EX", CLIENT_TTL);
    if (!raw) return undefined;
    // Separate from the GETEX on purpose: re-index only on a hit, so a lookup of
    // an unknown id never adds a phantom entry to the live count.
    await this.indexClient(clientId);
    return this.deserialize<RegisteredClient>(raw);
  }

  async getClientCount(): Promise<number> {
    await this.redis.zremrangebyscore(PREFIX.clientIndex, "-inf", Date.now());
    return this.redis.zcard(PREFIX.clientIndex);
  }

  private async indexClient(clientId: string): Promise<void> {
    await this.redis.zadd(PREFIX.clientIndex, Date.now() + CLIENT_TTL * 1000, clientId);
  }

  async clientExists(clientId: string): Promise<boolean> {
    return (await this.redis.exists(PREFIX.client + clientId)) === 1;
  }

  // ---- Pending Auth ----

  async storePendingAuth(pending: PendingAuthWithPKCE): Promise<void> {
    await this.redis.set(
      PREFIX.pending + pending.state,
      this.serialize(pending),
      "EX",
      PENDING_AUTH_TTL
    );
  }

  async consumePendingAuth(state: string): Promise<PendingAuthWithPKCE | undefined> {
    const raw = await this.redis.getdel(PREFIX.pending + state);
    if (!raw) return undefined;
    return this.deserialize<PendingAuthWithPKCE>(raw);
  }

  // ---- PKCE Codes ----

  async storePkceForCode(code: string, data: Omit<PkceForCodeData, "createdAt">): Promise<void> {
    const record: PkceForCodeData = { ...data, createdAt: Date.now() };
    await this.redis.set(PREFIX.pkce + code, this.serialize(record), "EX", PKCE_TTL);
  }

  async consumePkceForCode(code: string): Promise<PkceForCodeData | undefined> {
    const raw = await this.redis.getdel(PREFIX.pkce + code);
    if (!raw) return undefined;
    return this.deserialize<PkceForCodeData>(raw);
  }

  async claimUpstreamCode(code: string): Promise<boolean> {
    // Hashed, so that no usable code ends up in a key
    const key = PREFIX.claimedCode + createHash("sha256").update(code).digest("hex");
    return (await this.redis.set(key, "1", "EX", CLAIMED_CODE_TTL, "NX")) === "OK";
  }

  // ---- Sessions ----

  private sessionTtl(session: StoredOAuthSession): number {
    if (session.refreshToken) return SESSION_REFRESH_TTL;
    // TTL = time until expiry (minimum 60s to avoid immediate deletion)
    const ttl = Math.max(60, Math.ceil((session.expiresAt - Date.now()) / 1000));
    return ttl;
  }

  async storeSession(sessionId: string, session: StoredOAuthSession): Promise<void> {
    await this.redis.set(
      PREFIX.session + sessionId,
      this.serialize(session),
      "EX",
      this.sessionTtl(session)
    );
  }

  async getSession(sessionId: string): Promise<StoredOAuthSession | undefined> {
    const raw = await this.redis.get(PREFIX.session + sessionId);
    if (!raw) return undefined;
    return this.deserialize<StoredOAuthSession>(raw);
  }

  async updateSession(sessionId: string, session: StoredOAuthSession): Promise<void> {
    // Unconditional SET — the EXISTS + SET pattern has a TOCTOU race across pods.
    // If the session was deleted between the two calls, this would silently re-create it.
    // Matching FileStore behavior: just overwrite.
    await this.redis.set(
      PREFIX.session + sessionId,
      this.serialize(session),
      "EX",
      this.sessionTtl(session)
    );
  }

  async removeSession(sessionId: string): Promise<void> {
    await this.redis.del(PREFIX.session + sessionId);
  }

  // ---- MCP Sessions ----

  async storeMcpSession(sessionId: string, session: StoredMcpSession): Promise<void> {
    await this.redis.set(
      PREFIX.mcpSession + sessionId,
      this.serialize(session),
      "EX",
      MCP_SESSION_TTL
    );
  }

  async getMcpSession(sessionId: string): Promise<StoredMcpSession | undefined> {
    const raw = await this.redis.get(PREFIX.mcpSession + sessionId);
    if (!raw) return undefined;
    return this.deserialize<StoredMcpSession>(raw);
  }

  async touchMcpSession(sessionId: string): Promise<void> {
    // EXPIRE returns 0 if the key doesn't exist — safe no-op for already-evicted sessions
    await this.redis.expire(PREFIX.mcpSession + sessionId, MCP_SESSION_TTL);
  }

  async removeMcpSession(sessionId: string): Promise<void> {
    await this.redis.del(PREFIX.mcpSession + sessionId);
  }

  // ---- Lifecycle ----

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * Create a Redis-backed OAuthStore instance.
 */
export async function createRedisStore(redisUrl: string): Promise<OAuthStore> {
  const redis = new Redis(redisUrl, {
    // ioredis 6 defaults to RESP3 and only falls back to RESP2 when HELLO is
    // rejected with NOPROTO or "unknown command". A proxy in front of Redis
    // that refuses it any other way fails the handshake instead. Nothing here
    // needs RESP3, so stay on the v5 wire protocol.
    protocol: 2,
    maxRetriesPerRequest: 3,
    retryStrategy(times: number) {
      // Exponential backoff: 50ms, 100ms, 200ms, ... capped at 2s
      return Math.min(times * 50, 2000);
    },
  });

  // Verify connection
  await redis.ping();
  console.log("Redis connected for OAuth storage");

  return new RedisStore(redis);
}
