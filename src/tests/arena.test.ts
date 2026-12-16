import { describe, it, expect } from "vitest";
import { RANK_TIERS, getRankTier, BATTLE_TOPICS, LEADERBOARD_DATA } from "@/lib/arena";
import { getDomainQuestions } from "@/lib/curriculumEngine";

describe("Arena — Rank Tiers & Qualifications", () => {
  it("defines the 7 standard rank tiers in descending XP order", () => {
    expect(RANK_TIERS.length).toBe(7);
    expect(RANK_TIERS[0]?.name).toBe("Conqueror");
    expect(RANK_TIERS[RANK_TIERS.length - 1]?.name).toBe("Bronze");
  });

  it("correctly resolves student rank tier from XP score", () => {
    expect(getRankTier(5500).name).toBe("Conqueror");
    expect(getRankTier(3200).name).toBe("Grandmaster");
    expect(getRankTier(2100).name).toBe("Master");
    expect(getRankTier(1300).name).toBe("Diamond");
    expect(getRankTier(750).name).toBe("Gold");
    expect(getRankTier(250).name).toBe("Silver");
    expect(getRankTier(50).name).toBe("Bronze");
    expect(getRankTier(0).name).toBe("Bronze");
  });
});

describe("Arena — Battle Engine & Question Sampling", () => {
  it("provides valid technical battle topics with 5 questions per duel", () => {
    expect(BATTLE_TOPICS.length).toBe(18);
    for (const topic of BATTLE_TOPICS) {
      expect(topic.questionCount).toBe(5);
      expect(topic.label.length).toBeGreaterThan(0);
      expect(topic.description.length).toBeGreaterThan(0);
      expect(topic.branch.length).toBeGreaterThan(0);
      expect(topic.branchBadge.length).toBeGreaterThan(0);
      expect(["Beginner", "Intermediate", "Advanced", "Expert"]).toContain(topic.difficultyTier);
      expect(topic.activeBattlesCount).toBeGreaterThanOrEqual(10);
      expect(topic.tags.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("generates authentic, non-empty questions for each battle topic domain", () => {
    for (const topic of BATTLE_TOPICS) {
      const questions = getDomainQuestions(topic.id, "1v1 Duel", 5);
      expect(questions.length).toBe(5);
      for (const q of questions) {
        expect(q.question.length).toBeGreaterThan(10);
        expect(q.options.length).toBe(4);
        expect(q.correctIndex).toBeGreaterThanOrEqual(0);
        expect(q.correctIndex).toBeLessThan(4);
        expect(q.explanation.length).toBeGreaterThan(0);

        // Verify zero emojis in technical assessment content
        const emojiRegex = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u;
        expect(emojiRegex.test(q.question)).toBe(false);
      }
    }
  });

  it("verifies leaderboard rankings integrity and verified badges for Top 20", () => {
    expect(LEADERBOARD_DATA.length).toBe(20);
    expect(LEADERBOARD_DATA[0]?.rank).toBe(1);
    expect(LEADERBOARD_DATA[0]?.name).toBe("Aarav Sharma");
    expect(LEADERBOARD_DATA[19]?.rank).toBe(20);
    // All win rates should be between 50 and 100
    for (const student of LEADERBOARD_DATA) {
      expect(student.winRate).toBeGreaterThanOrEqual(50);
      expect(student.winRate).toBeLessThanOrEqual(100);
      expect(student.streak).toBeGreaterThan(0);
    }
  });

  it("verifies arena multiplayer room generator and scoring math", async () => {
    const {
      generateRoomId,
      calculateQuestionPoints,
      getShareableChallengeUrl,
      getWhatsAppShareUrl,
      getOrCreateArenaClientUid,
    } = await import("@/lib/arenaBattle");

    const id = generateRoomId();
    expect(id).toMatch(/^VS-[A-Z0-9]{5}$/);

    // Guest and authenticated UID stability
    expect(getOrCreateArenaClientUid("firebase-uid-123")).toBe("firebase-uid-123");
    const guest1 = getOrCreateArenaClientUid(null);
    const guest2 = getOrCreateArenaClientUid(undefined);
    expect(guest1).toMatch(/^guest-[a-z0-9]+$/);
    expect(guest2).toBe(guest1);

    const shareUrl = getShareableChallengeUrl(id);
    expect(shareUrl).toContain(`/arena?room=${id}`);

    const waUrl = getWhatsAppShareUrl(id, "React & Next.js");
    expect(waUrl).toContain("api.whatsapp.com/send");
    expect(waUrl).toContain(encodeURIComponent(shareUrl));

    // Scoring math
    // Fast answer (2 seconds taken out of 15): speed bonus should be high
    const fastScore = calculateQuestionPoints(true, 2000, 0, 15);
    expect(fastScore.points).toBeGreaterThan(130);
    expect(fastScore.speedBonus).toBeGreaterThan(40);
    expect(fastScore.streakMultiplier).toBe(1.0);
    expect(fastScore.newStreak).toBe(1);

    // Answer with streak 3: streakMultiplier should be 1.25x
    const streakScore = calculateQuestionPoints(true, 5000, 2, 15);
    expect(streakScore.streakMultiplier).toBe(1.25);
    expect(streakScore.newStreak).toBe(3);

    // Incorrect answer: points 0, streak resets to 0
    const wrongScore = calculateQuestionPoints(false, 3000, 5, 15);
    expect(wrongScore.points).toBe(0);
    expect(wrongScore.newStreak).toBe(0);
  });

  it("verifies arena procedural sound engine and safe server fallback", async () => {
    const {
      isSoundEnabled,
      setSoundEnabled,
      playCountdownTick,
      playBattleStart,
      playOptionSelect,
      playCorrectSound,
      playWrongSound,
      playStreakSound,
      playVictoryFanfare,
      triggerHaptic,
    } = await import("@/lib/arenaSound");

    // Setting & reading sound preference
    setSoundEnabled(true);
    expect(isSoundEnabled()).toBe(true);

    setSoundEnabled(false);
    expect(isSoundEnabled()).toBe(false);

    setSoundEnabled(true);
    expect(isSoundEnabled()).toBe(true);

    // Audio and haptics safely degrade in non-browser/mock environment without throwing
    expect(() => playCountdownTick(520)).not.toThrow();
    expect(() => playBattleStart()).not.toThrow();
    expect(() => playOptionSelect()).not.toThrow();
    expect(() => playCorrectSound()).not.toThrow();
    expect(() => playWrongSound()).not.toThrow();
    expect(() => playStreakSound(3)).not.toThrow();
    expect(() => playVictoryFanfare()).not.toThrow();
    expect(() => triggerHaptic(15)).not.toThrow();
  });

  it("verifies firestore doubt helpers are exported as functions", async () => {
    const firestore = await import("@/lib/firestore");
    expect(typeof firestore.getDoubtsFeed).toBe("function");
    expect(typeof firestore.getDoubtsByUser).toBe("function");
    expect(typeof firestore.getDoubtsForCompletedCourses).toBe("function");
    expect(typeof firestore.getUserEnrolledCourses).toBe("function");
    expect(typeof firestore.getHelperScore).toBe("function");
  }, 15000);
});
