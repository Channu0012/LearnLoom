// ---------------------------------------------------------------------------
// API Route: GET /api/leaderboard
// Server-authoritative global Top 20 leaderboard projection.
// Prevents full-user-collection client scans past 100 users and protects PII.
// ---------------------------------------------------------------------------
import { NextResponse } from "next/server";
import { adminDb, isFirebaseAdminConfigured } from "@/lib/firebase-admin";
import { LEADERBOARD_DATA, type LeaderboardStudent } from "@/lib/arena";
import type { UserDoc } from "@/lib/types";

export const dynamic = "force-dynamic";

function projectUserToLeaderboard(
  uid: string,
  data: Partial<UserDoc>,
  index: number
): LeaderboardStudent {
  const helperScore = data.helperScore || 0;
  const battleXp = data.xp || 0;
  const totalXp = Math.max(battleXp, helperScore * 10, battleXp + helperScore * 5);
  const battles = data.battlesPlayed || (data.doubtsAnswered || 0) + (data.doubtsPosted || 0);
  const won = data.battlesWon || data.studentsHelped || 0;
  const winRate =
    battles > 0 ? Math.min(100, Math.max(50, Math.round((won / Math.max(1, battles)) * 100))) : 70;
  const streak = Math.max(
    data.currentStreak || 0,
    data.battleStreak || 0,
    Math.min(12, Math.max(1, Math.floor(helperScore / 5)))
  );
  const verified = Boolean(
    data.isAdmin ||
    helperScore >= 30 ||
    (data.studentsHelped && data.studentsHelped > 0) ||
    (data.battlesWon && data.battlesWon >= 3)
  );

  return {
    rank: index + 1,
    name: data.displayName || "Scholar",
    campus: data.campus || "Self-Paced Scholar",
    xp: Math.max(totalXp, 120),
    battles: Math.max(battles, 1),
    winRate,
    streak,
    verified,
    topicDomain: "react",
    uid: data.uid || uid,
    photoURL: data.photoURL || null,
  };
}

export async function GET() {
  if (!isFirebaseAdminConfigured) {
    return NextResponse.json(
      { students: LEADERBOARD_DATA, source: "seed" },
      { headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" } }
    );
  }

  try {
    // Query top 50 by XP directly using Firestore's built-in single-field index
    const snap = await adminDb.collection("users").orderBy("xp", "desc").limit(50).get();

    const realUsers: LeaderboardStudent[] = snap.docs.map((docSnap, idx) =>
      projectUserToLeaderboard(docSnap.id, docSnap.data() as Partial<UserDoc>, idx)
    );

    const combined = [...realUsers];
    const existingUids = new Set(realUsers.map((u) => u.uid).filter(Boolean));
    for (const seed of LEADERBOARD_DATA) {
      if (combined.length >= 20) break;
      if (!seed.uid || !existingUids.has(seed.uid)) {
        combined.push(seed);
      }
    }

    combined.sort((a, b) => b.xp - a.xp);
    const ranked = combined.slice(0, 20).map((s, idx) => ({ ...s, rank: idx + 1 }));

    return NextResponse.json(
      { students: ranked, source: "database" },
      { headers: { "Cache-Control": "public, s-maxage=20, stale-while-revalidate=60" } }
    );
  } catch (error) {
    console.warn("[API] Leaderboard projection fallback:", error);
    return NextResponse.json({ students: LEADERBOARD_DATA, source: "fallback" });
  }
}
