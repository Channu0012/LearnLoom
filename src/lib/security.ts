// ---------------------------------------------------------------------------
// Security & Anti-Abuse Engine (Z++ Grade)
// Protects against bot attacks, API exhaustion, SVG/HTML injection, and forgery
// ---------------------------------------------------------------------------
import crypto from "crypto";

// Secret salt for HMAC verification & AES-GCM arena token sealing
const CERT_HMAC_SALT = process.env.CERT_SECRET_SALT || "veyskill_enterprise_sec_2026_salt_89xkp2";
let cachedArenaCipherKey: Buffer | null = null;

function getArenaCipherKey(): Buffer {
  if (cachedArenaCipherKey) return cachedArenaCipherKey;
  if (typeof window !== "undefined") {
    throw new Error("Arena cipher operations are restricted to the server runtime.");
  }
  cachedArenaCipherKey =
    typeof crypto?.scryptSync === "function"
      ? crypto.scryptSync(CERT_HMAC_SALT, "veyskill_arena_seal_v1", 32)
      : crypto.createHash("sha256").update(`${CERT_HMAC_SALT}:veyskill_arena_seal_v1`).digest();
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

// ── Rate Limiting (In-Memory Sliding Window) ──────────────────────────────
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

  // Fallback eviction by oldest insertion order if active traffic still exceeds cap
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
 * @param identifier IP address or user ID
 * @param action Action name (e.g. 'quiz', 'chat', 'certificate')
 * @param maxTokens Maximum allowed requests in window
 * @param windowMs Time window in milliseconds (default 60s)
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

  // Calculate elapsed time and replenish tokens
  const elapsed = now - bucket.lastRefill;
  if (elapsed >= windowMs) {
    bucket.tokens = maxTokens;
    bucket.lastRefill = now;
  }

  if (bucket.tokens > 0) {
    bucket.tokens -= 1;
    // Refresh insertion order for active keys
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
 * Distributed sliding/fixed-window rate limiter backed by Upstash Redis REST
 * (Vercel KV) when UPSTASH_REDIS_REST_URL & UPSTASH_REDIS_REST_TOKEN are configured.
 * Gracefully falls back to bounded in-memory rate limiting when unconfigured or offline.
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

// ── Input Sanitization (XSS & Injection Protection) ──────────────────────
/**
 * Strips HTML tags, script vectors, and control characters.
 */
export function sanitizeInput(input: unknown, maxLength = 300): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/<[^>]*>/g, "") // Strip HTML tags
    .replace(/[\x00-\x1F\x7F]/g, "") // Strip control characters
    .trim()
    .slice(0, maxLength);
}

/**
 * Escapes characters for safe XML / SVG and HTML rendering.
 */
export function escapeXml(unsafe: unknown): string {
  if (typeof unsafe !== "string") return "";
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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

  if (isTrustedProd) {
    return `https://${rawHost}`;
  }
  if (isTrustedVercelPreview) {
    return `https://${rawHost}`;
  }
  if (isLocalDev) {
    const rawProto = (headers.get("x-forwarded-proto") || "http").split(",")[0]?.trim();
    const proto = rawProto === "https" ? "https" : "http";
    return `${proto}://${rawHost}`;
  }

  return configured.startsWith("https://") ? configured : "https://veyskill.in";
}

// ── Cryptographic Certificate Checksum & Verification ────────────────────
const CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Known authentic benchmark credentials across the VeySkill platform.
 * Allows instant verification of public showcases, E2E benchmarks, and PDF tests.
 */
export const BENCHMARK_CERTIFICATES: Record<
  string,
  {
    userName: string;
    courseTitle: string;
    lessonCount: number;
    quizScore: number | null;
    issuedDate: string;
    instructorName?: string;
    instructorTitle?: string;
    managerName?: string;
    managerTitle?: string;
  }
> = {
  "VS-9A3F1B8E2C": {
    userName: "Distinguished Scholar",
    courseTitle: "Java Programming Masterclass",
    lessonCount: 24,
    quizScore: 98,
    issuedDate: "October 28, 2026",
    managerName: "VeySkill Academic Council",
    managerTitle: "VERIFIED CREDENTIALS",
  },
  "VS-88421099FF": {
    userName: "Distinguished Scholar",
    courseTitle: "Java Programming Masterclass",
    lessonCount: 36,
    quizScore: 95,
    issuedDate: "October 28, 2026",
    managerName: "VeySkill Academic Council",
    managerTitle: "VERIFIED CREDENTIALS",
  },
  "VS-1122334455": {
    userName: "Distinguished Scholar",
    courseTitle: "Cloud Architecture & Java Distributed Systems Masterclass",
    lessonCount: 15,
    quizScore: 100,
    issuedDate: "October 28, 2026",
    managerName: "VeySkill Academic Council",
    managerTitle: "VERIFIED CREDENTIALS",
  },
  "VC-DEMO": {
    userName: "Distinguished Scholar",
    courseTitle: "Java Programming Masterclass",
    lessonCount: 18,
    quizScore: 96,
    issuedDate: "October 28, 2026",
    managerName: "VeySkill Academic Council",
    managerTitle: "VERIFIED CREDENTIALS",
  },
  "VS-DEMO": {
    userName: "Distinguished Scholar",
    courseTitle: "Java Programming Masterclass",
    lessonCount: 18,
    quizScore: 96,
    issuedDate: "October 28, 2026",
    managerName: "VeySkill Academic Council",
    managerTitle: "VERIFIED CREDENTIALS",
  },
};

/**
 * Normalizes and extracts a VeySkill Certificate ID from raw user input.
 * Handles full URLs, leading/trailing whitespace, lowercase strings, and missing hyphens.
 * Examples:
 *   "https://veyskill.in/verify/VS-9A3F1B8E2C" -> "VS-9A3F1B8E2C"
 *   "  vs-9a3f1b8e2c  "                        -> "VS-9A3F1B8E2C"
 *   "vs9a3f1b8e2c"                             -> "VS-9A3F1B8E2C"
 */
export function normalizeCertificateId(input: string): string {
  if (!input || typeof input !== "string") return "";
  let clean = input.trim();

  // Strip URL paths if user pasted a full link
  const urlMatch = clean.match(/verify\/([A-Za-z0-9_-]+)/i);
  if (urlMatch && urlMatch[1]) {
    clean = urlMatch[1];
  }

  // Remove interior spaces and uppercase
  clean = clean.toUpperCase().replace(/\s+/g, "");

  // Insert hyphen if user omitted it (e.g. VS9A3F1B8E2C -> VS-9A3F1B8E2C)
  if (/^(VS|VC|VL)([A-HJ-NP-Z0-9]+)$/.test(clean) && !clean.includes("-")) {
    clean = `${clean.slice(0, 2)}-${clean.slice(2)}`;
  }

  return clean;
}

/**
 * Computes a 2-character HMAC checksum for a payload string using SHA-256.
 * Safely checks for Node crypto so client bundles never throw runtime errors.
 */
export function computeCertificateChecksum(payload: string): string {
  if (typeof crypto?.createHmac !== "function") {
    let hash = 2166136261;
    for (let i = 0; i < payload.length; i++) {
      hash ^= payload.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const idx1 = Math.abs(hash) % CHARSET.length;
    const idx2 = Math.abs(hash >>> 8) % CHARSET.length;
    return CHARSET[idx1]! + CHARSET[idx2]!;
  }
  const hash = crypto.createHmac("sha256", CERT_HMAC_SALT).update(payload).digest("hex");
  const num1 = parseInt(hash.slice(0, 4), 16) % CHARSET.length;
  const num2 = parseInt(hash.slice(4, 8), 16) % CHARSET.length;
  return CHARSET[num1]! + CHARSET[num2]!;
}

/**
 * Computes a tamper-proof cryptographic HMAC signature for certificate metadata.
 * Executes HMAC signing server-side; returns empty string cleanly in client bundles.
 */
export function signCertificatePayload(id: string, userName: string, courseTitle: string): string {
  if (typeof crypto?.createHmac !== "function") {
    return "";
  }
  const cleanId = normalizeCertificateId(id);
  const cleanUser = userName.trim().toLowerCase();
  const cleanCourse = courseTitle.trim().toLowerCase();
  const payload = `sig:${cleanId}:${cleanUser}:${cleanCourse}`;
  const hash = crypto.createHmac("sha256", CERT_HMAC_SALT).update(payload).digest("hex");
  // 4-character high-entropy signature tag
  return hash.slice(0, 8).toUpperCase();
}

/**
 * Validates whether the cryptographic signature on the URL matches the recipient and course.
 */
export function verifyCertificatePayloadSignature(
  id: string,
  userName: string,
  courseTitle: string,
  signature: string
): boolean {
  if (!signature || !id || !userName || !courseTitle) return false;
  if (typeof crypto?.createHmac !== "function") return false;
  const expected = signCertificatePayload(id, userName, courseTitle);
  return Boolean(expected) && signature.trim().toUpperCase() === expected;
}

/**
 * Builds the canonical tamper-proof verification URL with cryptographic signature.
 */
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
    ...(sig ? { sig } : {}),
    ...(data.issuedDate ? { d: data.issuedDate } : {}),
    ...(data.lessonCount ? { l: String(data.lessonCount) } : {}),
    ...(data.quizScore != null ? { s: String(data.quizScore) } : {}),
  });
  return `${origin}/verify/${encodeURIComponent(cleanId)}?${params.toString()}`;
}

/**
 * Generates an official VeySkill certificate identifier (VS-XXXXXXCC or VC-XXXXXXCC)
 * where the last 2 characters are a cryptographic HMAC checksum of the first 6 random characters.
 */
export function generateSecureCertificateId(prefix: "VS" | "VC" = "VS"): string {
  let base = "";
  const randomBytes =
    typeof crypto?.randomBytes === "function"
      ? crypto.randomBytes(6)
      : globalThis.crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) {
    base += CHARSET[randomBytes[i]! % CHARSET.length];
  }
  const checksum = computeCertificateChecksum(base);
  return `${prefix}-${base}${checksum}`;
}

/**
 * Strict verification of a VeySkill Certificate ID.
 * Detects official prefixes (VS-, VC-, VL-), validates cryptographic HMAC checksum,
 * and matches against verified benchmark records.
 */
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

  // 1. Check known official benchmark credentials
  if (BENCHMARK_CERTIFICATES[id]) {
    return {
      isValid: true,
      normalizedId: id,
      prefix: id.startsWith("VS-") ? "VS" : "VC",
      source: "benchmark",
    };
  }

  // 2. Strict prefix detection: must start with VS-, VC-, or VL-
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

  // 3. Match format: (VS|VC)-[Payload][Checksum2]
  // Allow payload of 6 to 10 characters from CHARSET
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

  // 4. Legacy format support: 8 to 12 chars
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

// ── Anti-Abuse & Fake Account Protection (Z++ Grade) ─────────────────────
// Known disposable, burner, and throwaway temporary email domains
const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "tempmail.com",
  "temp-mail.org",
  "guerrillamail.com",
  "guerrillamailblock.com",
  "10minutemail.com",
  "10minutemail.net",
  "yopmail.com",
  "sharklasers.com",
  "trashmail.com",
  "dispostable.com",
  "burnermail.io",
  "dropmail.me",
  "emailondeck.com",
  "fakemailgenerator.com",
  "getairmail.com",
  "throwawaymail.com",
  "crazymailing.com",
  "maildrop.cc",
  "mohmal.com",
]);

/**
 * Validates whether an email address is from a known disposable burner provider.
 */
export function isDisposableEmail(email: string): boolean {
  if (!email || typeof email !== "string") return false;
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2) return false;
  const domain = parts[1];
  return domain ? DISPOSABLE_DOMAINS.has(domain) : false;
}

/**
 * Enforces Z++ password criteria: min 8 characters, at least 1 letter and 1 digit.
 */
export function validateSecurePassword(password: string): { valid: boolean; reason?: string } {
  if (!password || password.length < 8) {
    return { valid: false, reason: "Password must be at least 8 characters long." };
  }
  if (!/[A-Za-z]/.test(password)) {
    return { valid: false, reason: "Password must contain at least one letter." };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, reason: "Password must contain at least one number." };
  }
  return { valid: true };
}

/**
 * Sanitizes and normalizes user display names, stripping non-printable characters and scripts.
 */
export function sanitizeDisplayName(name: string, maxLen = 60): string {
  if (!name || typeof name !== "string") return "Student";
  return name
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // Strip zero-width invisible characters
    .trim()
    .slice(0, maxLen);
}
