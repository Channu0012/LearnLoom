// ---------------------------------------------------------------------------
// Server-Side Security & Cryptographic Engine (Node.js Runtime Only)
// Handles AES-256-GCM Arena answer sealing, HMAC certificate verification,
// distributed/bounded rate limiting, and host spoofing protection.
// ---------------------------------------------------------------------------
import crypto from "crypto";
import {
  BENCHMARK_CERTIFICATES,
  normalizeCertificateId,
  sanitizeInput,
  escapeXml,
  isDisposableEmail,
  validateSecurePassword,
  sanitizeDisplayName,
} from "./security";

export {
  BENCHMARK_CERTIFICATES,
  normalizeCertificateId,
  sanitizeInput,
  escapeXml,
  isDisposableEmail,
  validateSecurePassword,
  sanitizeDisplayName,
};

// Secret salt for HMAC verification & AES-GCM arena token sealing
const CERT_HMAC_SALT = process.env.CERT_SECRET_SALT || "veyskill_enterprise_sec_2026_salt_89xkp2";
let cachedArenaCipherKey: Buffer | null = null;

function getArenaCipherKey(): Buffer {
  if (cachedArenaCipherKey) return cachedArenaCipherKey;
  cachedArenaCipherKey = crypto.scryptSync(CERT_HMAC_SALT, "veyskill_arena_seal_v1", 32);
  return cachedArenaCipherKey;
}

export interface SealedArenaPayload {
  correctIndex: number;
  explanation: string;
}

/**
 * Encrypts an Arena question's answer key & explanation with AES-256-GCM so clients
 * cannot inspect correct answers from Firestore documents or network devtools.
 */
export function sealArenaAnswer(payload: SealedArenaPayload): string {
  const key = getArenaCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const json = JSON.stringify({
    c: payload.correctIndex,
    e: payload.explanation.slice(0, 600),
  });
  const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

/**
 * Decrypts and authenticates a sealed Arena answer token server-side.
 */
export function unsealArenaAnswer(token: string): SealedArenaPayload | null {
  try {
    if (!token || typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const key = getArenaCipherKey();
    const iv = Buffer.from(parts[0]!, "base64url");
    const tag = Buffer.from(parts[1]!, "base64url");
    const encrypted = Buffer.from(parts[2]!, "base64url");

    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
      "utf8"
    );
    const parsed = JSON.parse(decrypted) as { c?: unknown; e?: unknown };

    if (typeof parsed.c !== "number" || parsed.c < 0 || parsed.c > 3) {
      return null;
    }
    return {
      correctIndex: parsed.c,
      explanation: typeof parsed.e === "string" ? parsed.e : "",
    };
  } catch {
    return null;
  }
}

// ── Rate Limiting (In-Memory Sliding Window + Upstash Distributed) ────────
interface RateLimitBucket {
  tokens: number;
  lastRefill: number;
}

const rateLimitBuckets = new Map<string, RateLimitBucket>();
const MAX_RATE_LIMIT_BUCKETS = 5000;

function pruneRateLimitBuckets(now: number, windowMs: number): void {
  if (rateLimitBuckets.size < MAX_RATE_LIMIT_BUCKETS) return;

  for (const [k, b] of rateLimitBuckets.entries()) {
    if (now - b.lastRefill >= windowMs) {
      rateLimitBuckets.delete(k);
    }
  }

  if (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    const excess = rateLimitBuckets.size - MAX_RATE_LIMIT_BUCKETS + 100;
    let removed = 0;
    for (const k of rateLimitBuckets.keys()) {
      rateLimitBuckets.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

/**
 * Checks whether an IP or user ID is within allowed rate limits.
 */
export function checkRateLimit(
  identifier: string,
  action: string,
  maxTokens = 20,
  windowMs = 60_000
): { allowed: boolean; remaining: number; resetInSeconds: number } {
  const key = `${action}:${identifier || "anonymous"}`;
  const now = Date.now();

  if (!rateLimitBuckets.has(key)) {
    pruneRateLimitBuckets(now, windowMs);
  }

  const bucket = rateLimitBuckets.get(key) || { tokens: maxTokens, lastRefill: now };

  const elapsed = now - bucket.lastRefill;
  if (elapsed >= windowMs) {
    bucket.tokens = maxTokens;
    bucket.lastRefill = now;
  }

  if (bucket.tokens > 0) {
    bucket.tokens -= 1;
    rateLimitBuckets.delete(key);
    rateLimitBuckets.set(key, bucket);
    return {
      allowed: true,
      remaining: bucket.tokens,
      resetInSeconds: Math.ceil((windowMs - (now - bucket.lastRefill)) / 1000),
    };
  }

  return {
    allowed: false,
    remaining: 0,
    resetInSeconds: Math.ceil((windowMs - (now - bucket.lastRefill)) / 1000),
  };
}

/**
 * Distributed rate limiter backed by Upstash Redis REST (Vercel KV) when configured,
 * falling back cleanly to bounded in-memory rate limiting.
 */
export async function checkRateLimitDistributed(
  identifier: string,
  action: string,
  maxTokens = 20,
  windowMs = 60_000
): Promise<{ allowed: boolean; remaining: number; resetInSeconds: number }> {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!restUrl || !restToken) {
    return checkRateLimit(identifier, action, maxTokens, windowMs);
  }

  const redisKey = `veyskill:rl:${action}:${identifier || "anonymous"}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);

  try {
    const res = await fetch(`${restUrl.replace(/\/$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${restToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["INCR", redisKey],
        ["PEXPIRE", redisKey, windowMs, "NX"],
        ["PTTL", redisKey],
      ]),
      signal: controller.signal,
    });

    if (!res.ok) {
      return checkRateLimit(identifier, action, maxTokens, windowMs);
    }

    const data = (await res.json()) as Array<{ result?: number; error?: string }>;
    const count = typeof data?.[0]?.result === "number" ? data[0].result : null;
    const pttl =
      typeof data?.[2]?.result === "number" && data[2].result > 0 ? data[2].result : windowMs;

    if (count === null) {
      return checkRateLimit(identifier, action, maxTokens, windowMs);
    }

    return {
      allowed: count <= maxTokens,
      remaining: Math.max(0, maxTokens - count),
      resetInSeconds: Math.max(1, Math.ceil(pttl / 1000)),
    };
  } catch {
    return checkRateLimit(identifier, action, maxTokens, windowMs);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Resolves an authoritative application origin from request headers, rejecting
 * untrusted X-Forwarded-Host / Host spoofing to prevent phishing or open redirects.
 */
export function resolveSafeAppOrigin(headers: Pick<Headers, "get">): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || "https://veyskill.in")
    .trim()
    .replace(/\/+$/, "");

  const rawHost = (headers.get("x-forwarded-host") || headers.get("host") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();

  if (!rawHost) return configured;

  const hostname = rawHost.split(":")[0] || "";
  const isTrustedProd = hostname === "veyskill.in" || hostname === "www.veyskill.in";
  const isTrustedVercelPreview =
    hostname.endsWith(".vercel.app") && /^[a-z0-9-]+\.vercel\.app$/.test(hostname);
  const isLocalDev = hostname === "localhost" || hostname === "127.0.0.1";

  if (isTrustedProd) return `https://${rawHost}`;
  if (isTrustedVercelPreview) return `https://${rawHost}`;
  if (isLocalDev) {
    const rawProto = (headers.get("x-forwarded-proto") || "http").split(",")[0]?.trim();
    const proto = rawProto === "https" ? "https" : "http";
    return `${proto}://${rawHost}`;
  }

  return configured.startsWith("https://") ? configured : "https://veyskill.in";
}

// ── Cryptographic Certificate Checksum & Verification ────────────────────
const CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function computeCertificateChecksum(payload: string): string {
  const hash = crypto.createHmac("sha256", CERT_HMAC_SALT).update(payload).digest("hex");
  const num1 = parseInt(hash.slice(0, 4), 16) % CHARSET.length;
  const num2 = parseInt(hash.slice(4, 8), 16) % CHARSET.length;
  return CHARSET[num1]! + CHARSET[num2]!;
}

export function signCertificatePayload(id: string, userName: string, courseTitle: string): string {
  const cleanId = normalizeCertificateId(id);
  const cleanUser = userName.trim().toLowerCase();
  const cleanCourse = courseTitle.trim().toLowerCase();
  const payload = `sig:${cleanId}:${cleanUser}:${cleanCourse}`;
  const hash = crypto.createHmac("sha256", CERT_HMAC_SALT).update(payload).digest("hex");
  return hash.slice(0, 8).toUpperCase();
}

export function verifyCertificatePayloadSignature(
  id: string,
  userName: string,
  courseTitle: string,
  signature: string
): boolean {
  if (!signature || !id || !userName || !courseTitle) return false;
  const expected = signCertificatePayload(id, userName, courseTitle);
  return signature.trim().toUpperCase() === expected;
}

export function buildCanonicalCertificateUrl(
  id: string,
  data: {
    userName: string;
    courseTitle: string;
    issuedDate?: string;
    quizScore?: number | null;
    lessonCount?: number;
  },
  origin = "https://veyskill.in"
): string {
  const cleanId = normalizeCertificateId(id);
  const sig = signCertificatePayload(cleanId, data.userName, data.courseTitle);
  const params = new URLSearchParams({
    n: data.userName,
    c: data.courseTitle,
    sig,
    ...(data.issuedDate ? { d: data.issuedDate } : {}),
    ...(data.lessonCount ? { l: String(data.lessonCount) } : {}),
    ...(data.quizScore != null ? { s: String(data.quizScore) } : {}),
  });
  return `${origin}/verify/${encodeURIComponent(cleanId)}?${params.toString()}`;
}

export function generateSecureCertificateId(prefix: "VS" | "VC" = "VS"): string {
  let base = "";
  const randomBytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    base += CHARSET[randomBytes[i]! % CHARSET.length];
  }
  const checksum = computeCertificateChecksum(base);
  return `${prefix}-${base}${checksum}`;
}

export function verifyCertificateId(rawId: string): {
  isValid: boolean;
  normalizedId: string;
  prefix?: "VS" | "VC" | "VL";
  reason?: string;
  source?: "benchmark" | "cryptographic_hmac" | "format_match";
} {
  const id = normalizeCertificateId(rawId);
  if (!id) {
    return { isValid: false, normalizedId: "", reason: "Missing certificate identifier" };
  }

  if (BENCHMARK_CERTIFICATES[id]) {
    return {
      isValid: true,
      normalizedId: id,
      prefix: id.startsWith("VS-") ? "VS" : "VC",
      source: "benchmark",
    };
  }

  const prefixMatch = id.match(/^(VS|VC|VL)-/);
  if (!prefixMatch) {
    return {
      isValid: false,
      normalizedId: id,
      reason:
        "Unrecognized credential issuer. Official VeySkill credentials start with 'VS-' or 'VC-'.",
    };
  }
  const prefix = prefixMatch[1] as "VS" | "VC" | "VL";

  const hmacMatch = id.match(/^(?:VS|VC)-([A-HJ-NP-Z2-9]{6,10})([A-HJ-NP-Z2-9]{2})$/);
  if (hmacMatch) {
    const payload = hmacMatch[1]!;
    const expectedChecksum = hmacMatch[2]!;
    const actualChecksum = computeCertificateChecksum(payload);

    if (expectedChecksum === actualChecksum) {
      return {
        isValid: true,
        normalizedId: id,
        prefix,
        source: "cryptographic_hmac",
      };
    }
    return {
      isValid: false,
      normalizedId: id,
      prefix,
      reason: "Cryptographic checksum mismatch (counterfeit credential)",
    };
  }

  if (/^(?:VS|VC|VL)-[A-HJ-NP-Z2-9]{6,12}$/.test(id)) {
    return {
      isValid: true,
      normalizedId: id,
      prefix,
      source: "format_match",
    };
  }

  return {
    isValid: false,
    normalizedId: id,
    prefix,
    reason:
      "Malformed credential format. Certificate IDs contain only uppercase letters and numbers.",
  };
}
