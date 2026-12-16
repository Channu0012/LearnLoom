// ---------------------------------------------------------------------------
// API Route: GET /api/arena/questions?topic=react&count=5
// Serves sanitized Arena battle questions with AES-256-GCM sealed answer tokens.
// Keeps full curriculumEngine question banks off client JS bundles & blocks DevTools cheating.
// ---------------------------------------------------------------------------
import { NextRequest, NextResponse } from "next/server";
import { getDomainQuestions, type DomainType } from "@/lib/curriculumEngine";
import { checkRateLimit, sealArenaAnswer } from "@/lib/serverSecurity";

export const dynamic = "force-dynamic";

const ALLOWED_TOPICS = new Set<string>([
  "react",
  "javascript",
  "python",
  "database",
  "algorithms",
  "systems",
  "devops",
  "ai_ml",
  "data_science",
  "ece_embedded",
  "eee_power",
  "mech_thermal",
  "civil_structural",
  "aptitude_quant",
  "os_networks",
  "cybersecurity",
  "science",
  "science_math",
  "science_physics",
]);

export async function GET(request: NextRequest) {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "127.0.0.1";

  const rate = checkRateLimit(ip, "arena-questions", 40, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Rate limit reached. Retry in ${rate.resetInSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(rate.resetInSeconds) } }
    );
  }

  const rawTopic = (request.nextUrl.searchParams.get("topic") || "react").trim();
  const topic = (ALLOWED_TOPICS.has(rawTopic) ? rawTopic : "react") as DomainType;
  const rawCount = Number(request.nextUrl.searchParams.get("count") || 5);
  const count = Math.max(1, Math.min(10, isNaN(rawCount) ? 5 : rawCount));

  const rawQuestions = getDomainQuestions(topic, "Technical Arena Challenge", count);

  const sanitizedQuestions = rawQuestions.slice(0, count).map((q) => ({
    question: q.question,
    options: q.options,
    challengeToken: sealArenaAnswer({
      correctIndex: q.correctIndex,
      explanation: q.explanation,
    }),
  }));

  return NextResponse.json(
    {
      topic,
      questions: sanitizedQuestions,
    },
    { status: 200 }
  );
}
