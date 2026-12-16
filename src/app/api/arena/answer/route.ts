// ---------------------------------------------------------------------------
// API Route: POST /api/arena/answer
// Decrypts and verifies a sealed Arena challengeToken after the player locks in their choice.
// Prevents answer inspection before submission.
// ---------------------------------------------------------------------------
import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, unsealArenaAnswer } from "@/lib/serverSecurity";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "127.0.0.1";

  const rate = checkRateLimit(ip, "arena-answer", 120, 60_000);
  if (!rate.allowed) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const body = await request.json().catch(() => null);
  const challengeToken = typeof body?.challengeToken === "string" ? body.challengeToken.trim() : "";
  const selectedOption = typeof body?.selectedOption === "number" ? body.selectedOption : -1;

  if (!challengeToken) {
    return NextResponse.json({ error: "Missing challengeToken" }, { status: 400 });
  }

  const unsealed = unsealArenaAnswer(challengeToken);
  if (!unsealed) {
    return NextResponse.json({ error: "Invalid or tampered challengeToken" }, { status: 400 });
  }

  return NextResponse.json({
    isCorrect: selectedOption === unsealed.correctIndex,
    correctIndex: unsealed.correctIndex,
    explanation: unsealed.explanation,
  });
}
