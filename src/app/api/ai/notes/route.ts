// ---------------------------------------------------------------------------
// API Route: POST /api/ai/notes
// Generates AI-powered study notes with rate limiting, bounded cache, & anti-abuse checks
// ---------------------------------------------------------------------------
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { generateNotes } from "@/lib/gemini";
import { checkRateLimitDistributed, sanitizeInput } from "@/lib/serverSecurity";

export const dynamic = "force-dynamic";

const NOTES_MEMORY_CACHE = new Map<string, { notes: string; cachedAt: number }>();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 200;

function makeNotesCacheKey(videoTitle: string, courseTitle: string, category: string): string {
  const normalized = `${courseTitle.toLowerCase()}::${videoTitle.toLowerCase()}::${category.toLowerCase()}`;
  return `notes_${crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 32)}`;
}

export async function POST(request: NextRequest) {
  try {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "127.0.0.1";

    // Rate limiting: Max 10 note generations per minute per IP
    const rate = await checkRateLimitDistributed(ip, "ai-notes", 10, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: `Rate limit reached. Please wait ${rate.resetInSeconds} seconds before generating more notes.`,
        },
        { status: 429, headers: { "Retry-After": String(rate.resetInSeconds) } }
      );
    }

    const body = await request.json().catch(() => null);
    const rawVideoTitle = body?.videoTitle;
    const rawCourseTitle = body?.courseTitle;
    const rawCategory = body?.courseCategory;

    const videoTitle = sanitizeInput(rawVideoTitle, 200);
    const courseTitle = sanitizeInput(rawCourseTitle, 200);
    const courseCategory = sanitizeInput(rawCategory, 100) || "General";

    if (!videoTitle || !courseTitle) {
      return NextResponse.json(
        { error: "Missing required parameters: videoTitle, courseTitle" },
        { status: 400 }
      );
    }

    const cacheKey = makeNotesCacheKey(videoTitle, courseTitle, courseCategory);
    const now = Date.now();

    // 1. Check in-memory bounded cache
    const memHit = NOTES_MEMORY_CACHE.get(cacheKey);
    if (memHit && now - memHit.cachedAt < CACHE_TTL_MS) {
      return NextResponse.json({ notes: memHit.notes, cached: true }, { status: 200 });
    }

    // 2. Check Firestore AI cache if Admin SDK is active
    try {
      const { adminDb, isFirebaseAdminConfigured } = await import("@/lib/firebase-admin");
      if (isFirebaseAdminConfigured) {
        const docSnap = await adminDb.collection("ai_cache").doc(cacheKey).get();
        if (docSnap.exists) {
          const data = docSnap.data();
          if (typeof data?.notes === "string" && data.notes.length > 0) {
            NOTES_MEMORY_CACHE.set(cacheKey, { notes: data.notes, cachedAt: now });
            return NextResponse.json({ notes: data.notes, cached: true }, { status: 200 });
          }
        }
      }
    } catch {
      // Cache lookup is non-blocking
    }

    const notes = await generateNotes(videoTitle, courseTitle, courseCategory);

    // Maintain bounded in-memory LRU cache
    if (NOTES_MEMORY_CACHE.size >= MAX_CACHE_SIZE) {
      const oldestKey = NOTES_MEMORY_CACHE.keys().next().value;
      if (oldestKey) NOTES_MEMORY_CACHE.delete(oldestKey);
    }
    NOTES_MEMORY_CACHE.set(cacheKey, { notes, cachedAt: now });

    // Persist asynchronously to Firestore AI cache when configured
    import("@/lib/firebase-admin")
      .then(async ({ adminDb, isFirebaseAdminConfigured }) => {
        if (isFirebaseAdminConfigured) {
          await adminDb.collection("ai_cache").doc(cacheKey).set({
            type: "notes",
            notes,
            createdAt: new Date().toISOString(),
          });
        }
      })
      .catch(() => {});

    return NextResponse.json({ notes }, { status: 200 });
  } catch (error) {
    console.error("[API] Notes generation error:", error);
    return NextResponse.json(
      { error: "An error occurred while generating study notes. Please retry." },
      { status: 500 }
    );
  }
}
