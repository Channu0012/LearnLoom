// ---------------------------------------------------------------------------
// VeySkill Arena — Real-Time Multiplayer Room & Challenge Engine
// Supports 1v1 friend duels, small group lobbies (up to 5), live answer sync,
// streak multipliers, and shareable WhatsApp/direct challenge links.
// ---------------------------------------------------------------------------

import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "./firebase";
import { COLLECTIONS } from "./constants";
import type { DomainType } from "./curriculumEngine";
import {
  BATTLE_TOPICS,
  type ArenaRoomDoc,
  type ArenaParticipant,
  type ArenaSealedQuestion,
} from "./arena";

// In-memory fallback cache for instant optimistic responsiveness & offline testing
const localRoomStore = new Map<string, ArenaRoomDoc>();
let inMemoryGuestUid: string | null = null;

const GUEST_UID_STORAGE_KEY = "veyskill_arena_guest_uid";

/**
 * Returns the authenticated Firebase UID, or a persistent browser guest UID so
 * unauthenticated creators and invitees maintain consistent identities across lobbies.
 */
export function getOrCreateArenaClientUid(authUid?: string | null): string {
  if (authUid && authUid.trim()) {
    return authUid.trim();
  }

  if (typeof window !== "undefined") {
    try {
      const existing =
        window.localStorage.getItem(GUEST_UID_STORAGE_KEY) ||
        window.sessionStorage.getItem(GUEST_UID_STORAGE_KEY);
      if (existing && existing.trim()) {
        inMemoryGuestUid = existing.trim();
        return inMemoryGuestUid;
      }
      const generated = `guest-${Math.random().toString(36).substring(2, 10)}`;
      window.localStorage.setItem(GUEST_UID_STORAGE_KEY, generated);
      window.sessionStorage.setItem(GUEST_UID_STORAGE_KEY, generated);
      inMemoryGuestUid = generated;
      return generated;
    } catch {
      // Fallback when storage is blocked
    }
  }

  if (!inMemoryGuestUid) {
    inMemoryGuestUid = `guest-${Math.random().toString(36).substring(2, 10)}`;
  }
  return inMemoryGuestUid;
}

/** Broadcast channel for cross-tab real-time sync when testing locally */
const localBroadcast =
  typeof window !== "undefined" && "BroadcastChannel" in window
    ? new BroadcastChannel("veyskill_arena_rooms")
    : null;

// ── ID & URL Helpers ─────────────────────────────────────────────────────────

export function generateRoomId(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let result = "VS-";
  for (let i = 0; i < 5; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

export function getShareableChallengeUrl(roomId: string): string {
  if (typeof window === "undefined") {
    return `https://veyskill.in/arena?room=${roomId}`;
  }
  return `${window.location.origin}/arena?room=${roomId}`;
}

export function getWhatsAppShareUrl(roomId: string, topicLabel: string): string {
  const url = getShareableChallengeUrl(roomId);
  const text = `[VeySkill Arena] Technical Quiz Duel Challenge: I created a live ${topicLabel} battle on VeySkill Arena. Test your skills and compete with me here: ${url}`;
  return `https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`;
}

// ── Score & Streak Calculations ──────────────────────────────────────────────

export function calculateQuestionPoints(
  isCorrect: boolean,
  timeTakenMs: number,
  currentStreak: number,
  timeLimitSeconds = 15
): { points: number; speedBonus: number; streakMultiplier: number; newStreak: number } {
  if (!isCorrect) {
    return { points: 0, speedBonus: 0, streakMultiplier: 1.0, newStreak: 0 };
  }

  const newStreak = currentStreak + 1;
  const timeTakenSec = Math.min(timeLimitSeconds, Math.max(0.5, timeTakenMs / 1000));
  const timeRemaining = Math.max(0, timeLimitSeconds - timeTakenSec);

  // Speed Bonus: 0 to 50 points based on response velocity
  const speedBonus = Math.round((timeRemaining / timeLimitSeconds) * 50);

  // Streak Multiplier:
  // 1 correct: 1.0x
  // 2 correct: 1.1x (+10%)
  // 3 correct: 1.25x (+25%)
  // 4+ correct: 1.5x (+50% blaze!)
  let streakMultiplier = 1.0;
  if (newStreak === 2) streakMultiplier = 1.1;
  else if (newStreak === 3) streakMultiplier = 1.25;
  else if (newStreak >= 4) streakMultiplier = 1.5;

  const basePoints = 100;
  const points = Math.round((basePoints + speedBonus) * streakMultiplier);

  return { points, speedBonus, streakMultiplier, newStreak };
}

// ── Room Lifecycle ───────────────────────────────────────────────────────────

export interface CreateRoomParams {
  topic: DomainType;
  hostUid: string;
  hostName: string;
  hostAvatar?: string | null;
  hostCampus?: string;
  maxPlayers?: number;
}

/**
 * Fetches sealed Arena questions from the server API (zero answers exposed in devtools).
 * Falls back to dynamic import only when offline or running in unit tests without HTTP server.
 */
export async function fetchArenaQuestions(
  topic: DomainType,
  count = 5
): Promise<ArenaSealedQuestion[]> {
  if (typeof window !== "undefined") {
    try {
      const res = await fetch(
        `/api/arena/questions?topic=${encodeURIComponent(topic)}&count=${count}`
      );
      if (res.ok) {
        const data = (await res.json()) as { questions?: ArenaSealedQuestion[] };
        if (Array.isArray(data.questions) && data.questions.length > 0) {
          return data.questions.slice(0, count);
        }
      }
    } catch {
      // Fallback if offline
    }
  }

  const { getDomainQuestions } = await import("./curriculumEngine");
  const raw = getDomainQuestions(topic, "Technical Arena Challenge", count);
  return raw.slice(0, count).map((q) => ({
    question: q.question,
    options: q.options,
    correctIndex: q.correctIndex,
    explanation: q.explanation,
  }));
}

/**
 * Verifies a player's selected option against a sealed server token (or fallback question).
 */
export async function verifyArenaOptionAnswer(
  question: ArenaSealedQuestion,
  selectedOption: number
): Promise<{ isCorrect: boolean; correctIndex: number; explanation: string }> {
  if (question.challengeToken && typeof window !== "undefined") {
    try {
      const res = await fetch("/api/arena/answer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeToken: question.challengeToken,
          selectedOption,
        }),
      });
      if (res.ok) {
        return (await res.json()) as {
          isCorrect: boolean;
          correctIndex: number;
          explanation: string;
        };
      }
    } catch {
      // Fall through cleanly if network hiccups
    }
  }

  const correctIndex = typeof question.correctIndex === "number" ? question.correctIndex : 0;
  return {
    isCorrect: selectedOption === correctIndex,
    correctIndex,
    explanation: question.explanation || "",
  };
}

export async function createArenaRoom(params: CreateRoomParams): Promise<ArenaRoomDoc> {
  const roomId = generateRoomId();
  const topicMeta = BATTLE_TOPICS.find((t) => t.id === params.topic);
  const topicLabel = topicMeta?.label || "Technical Challenge";

  // Select 5 sealed questions (no plaintext correctIndex stored in Firestore)
  const selectedQuestions = await fetchArenaQuestions(params.topic, 5);

  const initialParticipant: ArenaParticipant = {
    uid: params.hostUid,
    name: params.hostName,
    avatar: params.hostAvatar || null,
    campus: params.hostCampus || "VeySkill Scholar",
    isHost: true,
    score: 0,
    streak: 0,
    currentQ: 0,
    answers: [],
    status: "ready",
    updatedAt: Date.now(),
  };

  const room: ArenaRoomDoc = {
    id: roomId,
    hostUid: params.hostUid,
    hostName: params.hostName,
    topic: params.topic,
    topicLabel,
    maxPlayers: params.maxPlayers || 2,
    status: "waiting",
    createdAt: Date.now(),
    questions: selectedQuestions,
    participants: {
      [params.hostUid]: initialParticipant,
    },
  };

  // Optimistic local cache
  localRoomStore.set(roomId, room);
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(`arena_room_${roomId}`, JSON.stringify(room));
      localBroadcast?.postMessage({ type: "ROOM_UPDATED", room });
    } catch {}
  }

  // Firestore persistence
  try {
    const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, roomId);
    await setDoc(roomRef, {
      ...room,
      createdAtServer: serverTimestamp(),
    });
  } catch (err) {
    console.warn("Firestore arena room creation fallback to local:", err);
  }

  return room;
}

export async function fetchArenaRoom(roomId: string): Promise<ArenaRoomDoc | null> {
  const cleanId = roomId.trim().toUpperCase();

  // Try Firestore
  try {
    const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, cleanId);
    const snap = await getDoc(roomRef);
    if (snap.exists()) {
      const data = snap.data() as ArenaRoomDoc;
      localRoomStore.set(cleanId, data);
      return data;
    }
  } catch (err) {
    console.warn("Failed to fetch room from Firestore:", err);
  }

  // Fallback to local
  if (localRoomStore.has(cleanId)) {
    return localRoomStore.get(cleanId)!;
  }
  if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem(`arena_room_${cleanId}`);
      if (saved) {
        const parsed = JSON.parse(saved) as ArenaRoomDoc;
        localRoomStore.set(cleanId, parsed);
        return parsed;
      }
    } catch {}
  }

  return null;
}

export async function joinArenaRoom(
  roomId: string,
  user: {
    uid: string;
    name: string;
    avatar?: string | null;
    campus?: string;
  }
): Promise<ArenaRoomDoc> {
  const cleanId = roomId.trim().toUpperCase();
  const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, cleanId);

  let updatedRoom: ArenaRoomDoc | null = null;

  // Atomic Firestore transaction prevents race-condition room capacity overflow
  try {
    updatedRoom = await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return null;

      const room = snap.data() as ArenaRoomDoc;
      const participants = room.participants || {};
      const currentCount = Object.keys(participants).length;

      if (!participants[user.uid] && currentCount >= (room.maxPlayers || 2)) {
        throw new Error(`Room is full (maximum ${room.maxPlayers || 2} players).`);
      }
      if (room.status === "completed") {
        throw new Error("This battle has already concluded.");
      }

      const existing = participants[user.uid];
      const participant: ArenaParticipant = {
        uid: user.uid,
        name: user.name,
        avatar: user.avatar || null,
        campus: user.campus || "Scholar",
        isHost: existing ? existing.isHost : false,
        score: existing ? existing.score : 0,
        streak: existing ? existing.streak : 0,
        currentQ: existing ? existing.currentQ : 0,
        answers: existing ? existing.answers : [],
        status: existing ? existing.status : "ready",
        updatedAt: Date.now(),
      };

      const nextParticipants = {
        ...participants,
        [user.uid]: participant,
      };

      tx.update(roomRef, {
        [`participants.${user.uid}`]: participant,
      });

      return {
        ...room,
        participants: nextParticipants,
      };
    });
  } catch (err) {
    // Re-throw explicit business errors cleanly; fallback only on transport errors
    if (
      err instanceof Error &&
      (err.message.includes("Room is full") || err.message.includes("already concluded"))
    ) {
      throw err;
    }
    console.warn("Firestore transactional join fallback to local:", err);
  }

  if (!updatedRoom) {
    const room = await fetchArenaRoom(cleanId);
    if (!room) {
      throw new Error("Challenge room not found. Please verify your invite link or code.");
    }
    const currentCount = Object.keys(room.participants || {}).length;
    if (!room.participants[user.uid] && currentCount >= (room.maxPlayers || 2)) {
      throw new Error(`Room is full (maximum ${room.maxPlayers || 2} players).`);
    }
    if (room.status === "completed") {
      throw new Error("This battle has already concluded.");
    }
    const existing = room.participants[user.uid];
    const participant: ArenaParticipant = {
      uid: user.uid,
      name: user.name,
      avatar: user.avatar || null,
      campus: user.campus || "Scholar",
      isHost: existing ? existing.isHost : false,
      score: existing ? existing.score : 0,
      streak: existing ? existing.streak : 0,
      currentQ: existing ? existing.currentQ : 0,
      answers: existing ? existing.answers : [],
      status: existing ? existing.status : "ready",
      updatedAt: Date.now(),
    };
    updatedRoom = {
      ...room,
      participants: {
        ...room.participants,
        [user.uid]: participant,
      },
    };
  }

  // Sync optimistic local cache & broadcast tab updates
  localRoomStore.set(cleanId, updatedRoom);
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(`arena_room_${cleanId}`, JSON.stringify(updatedRoom));
      localBroadcast?.postMessage({ type: "ROOM_UPDATED", room: updatedRoom });
    } catch {}
  }

  return updatedRoom;
}

export async function startArenaBattle(roomId: string): Promise<void> {
  const cleanId = roomId.trim().toUpperCase();
  const room = await fetchArenaRoom(cleanId);
  if (!room) return;

  const updatedRoom: ArenaRoomDoc = {
    ...room,
    status: "active",
    startedAt: Date.now() + 3500, // 3.5s countdown before Q1
  };

  localRoomStore.set(cleanId, updatedRoom);
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(`arena_room_${cleanId}`, JSON.stringify(updatedRoom));
      localBroadcast?.postMessage({ type: "ROOM_UPDATED", room: updatedRoom });
    } catch {}
  }

  try {
    const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, cleanId);
    await updateDoc(roomRef, {
      status: "active",
      startedAt: updatedRoom.startedAt,
    });
  } catch (err) {
    console.warn("Firestore start arena battle fallback:", err);
  }
}

export async function submitPlayerAnswer(
  roomId: string,
  uid: string,
  answerData: {
    qIndex: number;
    selectedOption: number;
    isCorrect: boolean;
    timeTakenMs: number;
  }
): Promise<ArenaRoomDoc | null> {
  const cleanId = roomId.trim().toUpperCase();
  const clampedTimeMs = Math.max(500, Math.min(15_000, answerData.timeTakenMs || 15_000));
  const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, cleanId);

  let updatedRoom: ArenaRoomDoc | null = null;

  const computeNextRoom = (room: ArenaRoomDoc): ArenaRoomDoc => {
    const currentParticipant = room.participants[uid];
    if (!currentParticipant) return room;

    const existingAns = currentParticipant.answers?.[answerData.qIndex];
    if (existingAns) return room; // Idempotency guard prevents double submission

    const calc = calculateQuestionPoints(
      answerData.isCorrect,
      clampedTimeMs,
      currentParticipant.streak
    );

    const updatedAnswers = [...(currentParticipant.answers || [])];
    updatedAnswers[answerData.qIndex] = {
      qIndex: answerData.qIndex,
      selectedOption: answerData.selectedOption,
      isCorrect: answerData.isCorrect,
      timeTakenMs: clampedTimeMs,
      points: calc.points,
    };

    const isLastQuestion = answerData.qIndex >= 4;
    const updatedParticipant: ArenaParticipant = {
      ...currentParticipant,
      score: currentParticipant.score + calc.points,
      streak: calc.newStreak,
      currentQ: answerData.qIndex + 1,
      answers: updatedAnswers,
      status: isLastQuestion ? "finished" : "in_quiz",
      finishedAt: isLastQuestion ? Date.now() : undefined,
      updatedAt: Date.now(),
    };

    const updatedParticipants = {
      ...room.participants,
      [uid]: updatedParticipant,
    };

    const allFinished = Object.values(updatedParticipants).every((p) => p.status === "finished");

    return {
      ...room,
      participants: updatedParticipants,
      status: allFinished ? "completed" : room.status,
    };
  };

  // Atomic Firestore transaction guarantees safe concurrent score updates
  try {
    updatedRoom = await runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return null;
      const room = snap.data() as ArenaRoomDoc;
      const next = computeNextRoom(room);
      const nextParticipant = next.participants[uid];
      if (!nextParticipant) return room;

      tx.update(roomRef, {
        [`participants.${uid}`]: nextParticipant,
        ...(next.status === "completed" ? { status: "completed" } : {}),
      });
      return next;
    });
  } catch (err) {
    console.warn("Firestore transactional answer fallback to local:", err);
  }

  if (!updatedRoom) {
    const local = await fetchArenaRoom(cleanId);
    if (!local) return null;
    updatedRoom = computeNextRoom(local);
  }

  // Sync optimistic local cache & broadcast tab updates
  localRoomStore.set(cleanId, updatedRoom);
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(`arena_room_${cleanId}`, JSON.stringify(updatedRoom));
      localBroadcast?.postMessage({ type: "ROOM_UPDATED", room: updatedRoom });
    } catch {}
  }

  return updatedRoom;
}

export function subscribeArenaRoom(
  roomId: string,
  callback: (_room: ArenaRoomDoc | null) => void
): () => void {
  const cleanId = roomId.trim().toUpperCase();

  // Instant optimistic fire from local store
  if (localRoomStore.has(cleanId)) {
    callback(localRoomStore.get(cleanId)!);
  } else if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem(`arena_room_${cleanId}`);
      if (saved) {
        callback(JSON.parse(saved) as ArenaRoomDoc);
      }
    } catch {}
  }

  // Broadcast channel listener for multi-tab testing
  const onBroadcast = (e: MessageEvent) => {
    if (e.data?.type === "ROOM_UPDATED" && e.data?.room?.id === cleanId) {
      callback(e.data.room);
    }
  };
  localBroadcast?.addEventListener("message", onBroadcast);

  // Firestore onSnapshot listener
  let unsubFirestore: (() => void) | null = null;
  try {
    const roomRef = doc(db, COLLECTIONS.ARENA_ROOMS, cleanId);
    unsubFirestore = onSnapshot(
      roomRef,
      (snap) => {
        if (snap.exists()) {
          const roomData = snap.data() as ArenaRoomDoc;
          localRoomStore.set(cleanId, roomData);
          callback(roomData);
        } else {
          // If Firestore doc not found, check local
          if (localRoomStore.has(cleanId)) {
            callback(localRoomStore.get(cleanId)!);
          }
        }
      },
      (err) => {
        console.warn("Firestore arena listener error:", err);
      }
    );
  } catch (err) {
    console.warn("Failed to subscribe to arena room:", err);
  }

  return () => {
    unsubFirestore?.();
    localBroadcast?.removeEventListener("message", onBroadcast);
  };
}
