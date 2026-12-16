// ---------------------------------------------------------------------------
// Browser-Safe Security, Sanitization & Credential Helpers
// Zero Node.js built-ins — safe to import in React Client Components.
// Server-only crypto, rate limiting & HMAC signing live in serverSecurity.ts.
// ---------------------------------------------------------------------------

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

// ── Certificate Registry & Normalization Helpers ─────────────────────────
/**
 * Known authentic benchmark credentials across the VeySkill platform.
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
 * Builds a canonical certificate verification URL in browser components without exposing server secrets.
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
  const params = new URLSearchParams({
    n: data.userName,
    c: data.courseTitle,
    ...(data.issuedDate ? { d: data.issuedDate } : {}),
    ...(data.lessonCount ? { l: String(data.lessonCount) } : {}),
    ...(data.quizScore != null ? { s: String(data.quizScore) } : {}),
  });
  return `${origin}/verify/${encodeURIComponent(cleanId)}?${params.toString()}`;
}

/**
 * Browser-safe offline format check for certificate IDs (authoritative verification uses /api/verify).
 */
export function verifyCertificateId(rawId: string): {
  isValid: boolean;
  normalizedId: string;
  prefix?: "VS" | "VC" | "VL";
  reason?: string;
  source?: "benchmark" | "format_match";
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

// ── Anti-Abuse & Fake Account Protection ─────────────────────────────────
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

export function isDisposableEmail(email: string): boolean {
  if (!email || typeof email !== "string") return false;
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2) return false;
  const domain = parts[1];
  return domain ? DISPOSABLE_DOMAINS.has(domain) : false;
}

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

export function sanitizeDisplayName(name: string, maxLen = 60): string {
  if (!name || typeof name !== "string") return "Student";
  return name
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .slice(0, maxLen);
}
