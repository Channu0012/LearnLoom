import { NextRequest, NextResponse } from "next/server";
import { adminAuth, adminDb, isFirebaseAdminConfigured } from "@/lib/firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { checkRateLimit } from "@/lib/serverSecurity";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const ip =
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      request.headers.get("x-real-ip") ||
      "127.0.0.1";

    const ipRate = checkRateLimit(ip, "arena-reward-ip", 30, 60_000);
    if (!ipRate.allowed) {
      return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body.uid !== "string" || !body.uid.trim()) {
      return NextResponse.json({ error: "Invalid payload: uid required" }, { status: 400 });
    }

    const targetUid = body.uid.trim();
    const delta = typeof body.delta === "number" ? Math.max(-50, Math.min(50, body.delta)) : 0;
    const xpDelta = typeof body.xpDelta === "number" ? Math.max(0, Math.min(250, body.xpDelta)) : 0;
    const incrementHelped = Boolean(body.incrementStudentsHelped);
    const incrementBattlesPlayed = Boolean(body.incrementBattlesPlayed);
    const incrementBattlesWon = Boolean(body.incrementBattlesWon);
    const incrementBattleStreak = Boolean(body.incrementBattleStreak);
    const streak = typeof body.streak === "number" ? Math.max(0, body.streak) : undefined;
    const currentStreak =
      typeof body.currentStreak === "number" ? Math.max(0, body.currentStreak) : undefined;

    if (!isFirebaseAdminConfigured) {
      // In local dev without admin keys, acknowledge request gracefully
      return NextResponse.json({ success: true, mocked: true });
    }

    // Require verified Firebase Auth ID token in production
    const authHeader = request.headers.get("authorization") || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearerToken) {
      return NextResponse.json(
        { error: "Unauthorized: valid Firebase auth token required" },
        { status: 401 }
      );
    }

    let requesterUid = "";
    try {
      const decoded = await adminAuth.verifyIdToken(bearerToken);
      requesterUid = decoded.uid;
    } catch {
      return NextResponse.json({ error: "Unauthorized: invalid auth token" }, { status: 401 });
    }

    const userRate = checkRateLimit(requesterUid, "arena-reward-user", 20, 60_000);
    if (!userRate.allowed) {
      return NextResponse.json({ error: "Too many reward requests" }, { status: 429 });
    }

    const isSelfProgression =
      xpDelta > 0 ||
      incrementBattlesPlayed ||
      incrementBattlesWon ||
      incrementBattleStreak ||
      typeof streak === "number" ||
      typeof currentStreak === "number";

    if (isSelfProgression && requesterUid !== targetUid) {
      return NextResponse.json(
        { error: "Forbidden: cannot mutate another scholar's battle XP or streak" },
        { status: 403 }
      );
    }

    const userRef = adminDb.collection("users").doc(targetUid);
    const updates: Record<string, unknown> = {};

    if (delta !== 0) {
      updates.helperScore = FieldValue.increment(delta);
    }
    if (xpDelta > 0) {
      updates.xp = FieldValue.increment(xpDelta);
    }
    if (incrementHelped) {
      updates.studentsHelped = FieldValue.increment(1);
    }
    if (incrementBattlesPlayed) {
      updates.battlesPlayed = FieldValue.increment(1);
    }
    if (incrementBattlesWon) {
      updates.battlesWon = FieldValue.increment(1);
    }
    if (incrementBattleStreak) {
      updates.battleStreak = FieldValue.increment(1);
    } else if (typeof streak === "number") {
      updates.battleStreak = streak;
    }
    if (typeof currentStreak === "number") {
      updates.currentStreak = currentStreak;
    }

    if (Object.keys(updates).length > 0) {
      await userRef.set(updates, { merge: true });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[API] Arena reward error:", error);
    return NextResponse.json({ error: "Failed to update helper rewards" }, { status: 500 });
  }
}
