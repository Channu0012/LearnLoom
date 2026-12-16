// ---------------------------------------------------------------------------
// API Route: POST /api/ai/quiz
// Generates AI-powered MCQ assessment for a lesson with caching, rate-limiting & sanitization
// ---------------------------------------------------------------------------
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { generateQuiz } from "@/lib/gemini";
import { shuffleOptions, type QuizQuestion } from "@/lib/curriculumEngine";
import { checkRateLimitDistributed, sanitizeInput } from "@/lib/serverSecurity";

export const dynamic = "force-dynamic";

const QUIZ_MEMORY_CACHE = new Map<string, { questions: QuizQuestion[]; cachedAt: number }>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 200;

function makeQuizCacheKey(
  videoTitle: string,
  courseTitle: string,
  category: string,
  lessonIndex: number
): string {
  const normalized = `${courseTitle.toLowerCase()}::${videoTitle.toLowerCase()}::${category.toLowerCase()}::${lessonIndex}`;
  return `quiz_${crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 32)}`;
}

export async function POST(request: NextRequest) {
  try {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "127.0.0.1";

    const rate = await checkRateLimitDistributed(ip, "ai-quiz", 15, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: `Rate limit reached. Please wait ${rate.resetInSeconds} seconds before requesting a new assessment.`,
        },
        { status: 429, headers: { "Retry-After": String(rate.resetInSeconds) } }
      );
    }

    const body = await request.json().catch(() => null);
    const rawVideoTitle = body?.videoTitle;
    const rawCourseTitle = body?.courseTitle;
    const rawCategory = body?.courseCategory;
    const lessonIndex = Math.max(0, Number(body?.lessonIndex) || 0);
    const totalLessons = Math.max(1, Number(body?.totalLessons) || 1);

    const videoTitle = sanitizeInput(rawVideoTitle, 200);
    const courseTitle = sanitizeInput(rawCourseTitle, 200);
    const courseCategory = sanitizeInput(rawCategory, 100) || "General";

    if (!videoTitle || !courseTitle) {
      return NextResponse.json(
        { error: "Missing required parameters: videoTitle, courseTitle" },
        { status: 400 }
      );
    }

    const cacheKey = makeQuizCacheKey(videoTitle, courseTitle, courseCategory, lessonIndex);
    const now = Date.now();

    const memHit = QUIZ_MEMORY_CACHE.get(cacheKey);
    if (memHit && now - memHit.cachedAt < CACHE_TTL_MS) {
      return NextResponse.json(
        { questions: memHit.questions.map((q) => shuffleOptions(q)), cached: true },
        { status: 200 }
      );
    }

    try {
      const { adminDb, isFirebaseAdminConfigured } = await import("@/lib/firebase-admin");
      if (isFirebaseAdminConfigured) {
        const docSnap = await adminDb.collection("ai_cache").doc(cacheKey).get();
        if (docSnap.exists) {
          const data = docSnap.data();
          if (Array.isArray(data?.questions) && data.questions.length > 0) {
            const dbQuestions = data.questions as QuizQuestion[];
            QUIZ_MEMORY_CACHE.set(cacheKey, { questions: dbQuestions, cachedAt: now });
            return NextResponse.json(
              { questions: dbQuestions.map((q) => shuffleOptions(q)), cached: true },
              { status: 200 }
            );
          }
        }
      }
    } catch {
      // Cache lookup is non-blocking
    }

    const questions = await generateQuiz(
      videoTitle,
      courseTitle,
      courseCategory,
      lessonIndex,
      totalLessons
    );

    if (QUIZ_MEMORY_CACHE.size >= MAX_CACHE_SIZE) {
      const oldestKey = QUIZ_MEMORY_CACHE.keys().next().value;
      if (oldestKey) QUIZ_MEMORY_CACHE.delete(oldestKey);
    }
    QUIZ_MEMORY_CACHE.set(cacheKey, { questions, cachedAt: now });

    import("@/lib/firebase-admin")
      .then(async ({ adminDb, isFirebaseAdminConfigured }) => {
        if (isFirebaseAdminConfigured) {
          await adminDb.collection("ai_cache").doc(cacheKey).set({
            type: "quiz",
            questions,
            createdAt: new Date().toISOString(),
          });
        }
      })
      .catch(() => {});

    return NextResponse.json({ questions }, { status: 200 });
  } catch (error) {
    console.error("[API] Quiz generation error:", error);
    // Bulletproof fallback to ensure student is never blocked
    const fallbackQuestions = [
      {
        question: "Which evaluation criteria best signifies that a system is ready for production?",
        options: [
          "Passing automated test coverage, strict type checks, and load tolerance",
          "The code compiles locally without running any unit tests",
          "Omitting integration boundaries to speed up deployment",
          "Deploying changes without code review or security auditing",
        ],
        correctIndex: 0,
        explanation:
          "Production readiness requires automated test suites, type verification, and validated operational resiliency.",
      },
    ];
    return NextResponse.json({ questions: fallbackQuestions }, { status: 200 });
  }
}
