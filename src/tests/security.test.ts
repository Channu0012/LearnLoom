import { describe, it, expect } from "vitest";
import {
  checkRateLimit,
  checkRateLimitDistributed,
  sealArenaAnswer,
  unsealArenaAnswer,
  sanitizeInput,
  escapeXml,
  generateSecureCertificateId,
  verifyCertificateId,
  isDisposableEmail,
  validateSecurePassword,
  sanitizeDisplayName,
  signCertificatePayload,
  verifyCertificatePayloadSignature,
  buildCanonicalCertificateUrl,
  resolveSafeAppOrigin,
} from "@/lib/serverSecurity";

describe("Security Engine Tests (Z++ Enterprise Protection)", () => {
  describe("checkRateLimit", () => {
    it("allows requests up to max tokens and blocks excess requests", () => {
      const id = "test-user-" + Math.random();
      const first = checkRateLimit(id, "test-action", 3, 60_000);
      expect(first.allowed).toBe(true);
      expect(first.remaining).toBe(2);

      checkRateLimit(id, "test-action", 3, 60_000);
      checkRateLimit(id, "test-action", 3, 60_000);

      const fourth = checkRateLimit(id, "test-action", 3, 60_000);
      expect(fourth.allowed).toBe(false);
      expect(fourth.remaining).toBe(0);
      expect(fourth.resetInSeconds).toBeGreaterThan(0);
    });
  });

  describe("sanitizeInput", () => {
    it("strips HTML tags and script injections", () => {
      const malicious = '<script>alert("xss")</script>Hello World<b>!</b>';
      const clean = sanitizeInput(malicious);
      expect(clean).toBe('alert("xss")Hello World!');
      expect(clean).not.toContain("<script>");
      expect(clean).not.toContain("<b>");
    });

    it("respects max length limits", () => {
      const longStr = "A".repeat(500);
      const truncated = sanitizeInput(longStr, 50);
      expect(truncated.length).toBe(50);
    });
  });

  describe("escapeXml", () => {
    it("properly escapes XML and SVG reserved characters", () => {
      const raw = `<svg onload="alert('hack')">&"test"</svg>`;
      const escaped = escapeXml(raw);
      expect(escaped).toBe(
        `&lt;svg onload=&quot;alert(&apos;hack&apos;)&quot;&gt;&amp;&quot;test&quot;&lt;/svg&gt;`
      );
    });
  });

  describe("Cryptographic Certificate Checksum & Verification", () => {
    it("generates a valid certificate ID with correct format", () => {
      const certId = generateSecureCertificateId();
      expect(certId).toMatch(/^(VS|VC)-[A-HJ-NP-Z2-9]{8}$/);
    });

    it("verifies an authentic generated certificate ID as valid", () => {
      const certId = generateSecureCertificateId();
      const result = verifyCertificateId(certId);
      expect(result.isValid).toBe(true);
    });

    it("detects tampered / counterfeit certificate IDs", () => {
      const certId = generateSecureCertificateId();
      // Tamper with the last character (the checksum)
      const lastChar = certId[certId.length - 1];
      const tamperedChar = lastChar === "A" ? "B" : "A";
      const tamperedId = certId.slice(0, -1) + tamperedChar;

      const result = verifyCertificateId(tamperedId);
      expect(result.isValid).toBe(false);
      expect(result.reason).toContain("checksum mismatch");
    });

    it("detects and normalizes pasted URLs and unhyphenated codes", () => {
      const validFromUrl = verifyCertificateId("https://veyskill.in/verify/VS-9A3F1B8E2C");
      expect(validFromUrl.isValid).toBe(true);
      expect(validFromUrl.normalizedId).toBe("VS-9A3F1B8E2C");

      const validFromDemo = verifyCertificateId("vc-demo");
      expect(validFromDemo.isValid).toBe(true);
      expect(validFromDemo.normalizedId).toBe("VC-DEMO");

      const validUnhyphenated = verifyCertificateId("vs9a3f1b8e2c");
      expect(validUnhyphenated.isValid).toBe(true);
      expect(validUnhyphenated.normalizedId).toBe("VS-9A3F1B8E2C");

      const validPadded = verifyCertificateId("   VS-9A3F1B8E2C   \n");
      expect(validPadded.isValid).toBe(true);
      expect(validPadded.normalizedId).toBe("VS-9A3F1B8E2C");
    });

    it("rejects malformed and forged IDs", () => {
      expect(verifyCertificateId("invalid-id").isValid).toBe(false);
      expect(verifyCertificateId("").isValid).toBe(false);
      expect(verifyCertificateId("FAKE-12345678").isValid).toBe(false);
      expect(verifyCertificateId("VS-FAKECERT12").isValid).toBe(false);
    });

    it("signs and verifies certificate payload URLs preventing tampering", () => {
      const id = "VS-9A3F1B8E2C";
      const user = "Alex Morgan";
      const course = "Java Programming Masterclass";

      const sig = signCertificatePayload(id, user, course);
      expect(sig).toBeDefined();
      expect(sig.length).toBe(8);

      expect(verifyCertificatePayloadSignature(id, user, course, sig)).toBe(true);
      expect(verifyCertificatePayloadSignature(id, "Hacker User", course, sig)).toBe(false);
      expect(verifyCertificatePayloadSignature(id, user, "Fake Course", sig)).toBe(false);
    });

    it("builds complete canonical verification URLs with signed metadata", () => {
      const url = buildCanonicalCertificateUrl("VS-9A3F1B8E2C", {
        userName: "Alex Morgan",
        courseTitle: "Java Programming Masterclass",
        issuedDate: "October 27, 2026",
        quizScore: 95,
        lessonCount: 16,
      });

      expect(url).toContain("https://veyskill.in/verify/VS-9A3F1B8E2C?");
      expect(url).toContain("n=Alex+Morgan");
      expect(url).toContain("c=Java+Programming+Masterclass");
      expect(url).toContain("sig=");
      expect(url).toContain("s=95");
      expect(url).toContain("l=16");
    });
  });

  describe("Anti-Abuse & Fake Account Protection (Z++ Grade)", () => {
    it("detects and blocks disposable temporary burner emails", () => {
      expect(isDisposableEmail("bot@mailinator.com")).toBe(true);
      expect(isDisposableEmail("hacker@tempmail.com")).toBe(true);
      expect(isDisposableEmail("spammer@guerrillamail.com")).toBe(true);
      expect(isDisposableEmail("attacker@10minutemail.com")).toBe(true);
      expect(isDisposableEmail("student@gmail.com")).toBe(false);
      expect(isDisposableEmail("user@outlook.com")).toBe(false);
      expect(isDisposableEmail("learner@university.edu")).toBe(false);
    });

    it("enforces strong password policy against brute-force / bots", () => {
      expect(validateSecurePassword("short").valid).toBe(false);
      expect(validateSecurePassword("allletters").valid).toBe(false);
      expect(validateSecurePassword("12345678").valid).toBe(false);
      expect(validateSecurePassword("ValidPass123").valid).toBe(true);
    });

    it("sanitizes display names and strips zero-width invisibles", () => {
      const maliciousName = "<script>hack()</script>Alex\u200B\uFEFF";
      const clean = sanitizeDisplayName(maliciousName);
      expect(clean).toBe("Alex");
      expect(clean).not.toContain("<script>");
      expect(clean).not.toContain("\u200B");
    });

    it("resolves trusted origins and rejects spoofed host headers", () => {
      const mkHeaders = (map: Record<string, string>) =>
        ({
          get: (k: string) => map[k.toLowerCase()] ?? null,
        }) as Pick<Headers, "get">;

      expect(resolveSafeAppOrigin(mkHeaders({ "x-forwarded-host": "evil.attacker.com" }))).toBe(
        "https://veyskill.in"
      );
      expect(resolveSafeAppOrigin(mkHeaders({ host: "veyskill.in" }))).toBe("https://veyskill.in");
      expect(
        resolveSafeAppOrigin(mkHeaders({ "x-forwarded-host": "learnloom-preview.vercel.app" }))
      ).toBe("https://learnloom-preview.vercel.app");
      expect(resolveSafeAppOrigin(mkHeaders({ host: "localhost:3000" }))).toBe(
        "http://localhost:3000"
      );
    });
  });

  describe("Arena Answer Sealing & Distributed Rate Limiter", () => {
    it("seals and unseals Arena answer payloads with tamper protection", () => {
      const token = sealArenaAnswer({
        correctIndex: 2,
        explanation: "Binary search runs in O(log n) sorted time.",
      });
      expect(token.split(".").length).toBe(3);

      const unsealed = unsealArenaAnswer(token);
      expect(unsealed).toEqual({
        correctIndex: 2,
        explanation: "Binary search runs in O(log n) sorted time.",
      });

      // Tampering with ciphertext or auth tag must fail decryption
      const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
      expect(unsealArenaAnswer(tampered)).toBeNull();
      expect(unsealArenaAnswer("invalid.token")).toBeNull();
    });

    it("falls back cleanly to bounded in-memory rate limiting when Redis env is unset", async () => {
      const id = "dist-test-" + Math.random();
      const r1 = await checkRateLimitDistributed(id, "arena-test", 2, 60_000);
      const r2 = await checkRateLimitDistributed(id, "arena-test", 2, 60_000);
      const r3 = await checkRateLimitDistributed(id, "arena-test", 2, 60_000);

      expect(r1.allowed).toBe(true);
      expect(r2.allowed).toBe(true);
      expect(r3.allowed).toBe(false);
    });
  });
});
