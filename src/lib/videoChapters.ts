// ---------------------------------------------------------------------------
// Long-Form Video -> Structured Playlist & Study Plan Engine
// Turns 2-hour to 10-hour mega-videos into digestible, timestamped modules.
// ---------------------------------------------------------------------------
import { LIMITS } from "./constants";

export type StudyPacingMode = "smart" | "chapters" | "sprint" | "deep";

export interface RawVideoChapter {
  title: string;
  startSeconds: number;
  endSeconds?: number;
}

export interface PlannedStudySegment {
  title: string;
  startSeconds: number;
  endSeconds?: number;
  durationSeconds?: number;
  chapterCount: number;
}

const MODE_CONFIG: Record<
  Exclude<StudyPacingMode, "chapters">,
  { targetSeconds: number; minSeconds: number; maxSeconds: number; splitAboveSeconds: number }
> = {
  sprint: {
    targetSeconds: 10 * 60,
    minSeconds: 6 * 60,
    maxSeconds: 16 * 60,
    splitAboveSeconds: 20 * 60,
  },
  smart: {
    targetSeconds: 20 * 60,
    minSeconds: 12 * 60,
    maxSeconds: 30 * 60,
    splitAboveSeconds: 40 * 60,
  },
  deep: {
    targetSeconds: 45 * 60,
    minSeconds: 28 * 60,
    maxSeconds: 65 * 60,
    splitAboveSeconds: 80 * 60,
  },
};

/**
 * Parses timestamps like "12:34", "1:05:20", "[00:45]" into whole seconds.
 */
export function parseTimestampToSeconds(raw: string): number | null {
  const cleaned = raw.trim().replace(/^[[(]+|[\])]+$/g, "");
  const parts = cleaned.split(":");
  if (parts.length < 2 || parts.length > 3) return null;

  const nums = parts.map((p) => {
    if (!/^\d{1,3}$/.test(p)) return NaN;
    return parseInt(p, 10);
  });
  if (nums.some((n) => Number.isNaN(n) || n < 0)) return null;

  if (nums.length === 2) {
    const [mins, secs] = nums as [number, number];
    if (secs >= 60) return null;
    return mins * 60 + secs;
  }

  const [hours, mins, secs] = nums as [number, number, number];
  if (mins >= 60 || secs >= 60) return null;
  return hours * 3600 + mins * 60 + secs;
}

/**
 * Parses flexible duration strings such as "2h 30m", "1:45:00", "150m", or "9000".
 */
export function parseDurationInputToSeconds(raw: string): number | null {
  const input = raw.trim().toLowerCase();
  if (!input) return null;

  if (input.includes(":")) {
    const ts = parseTimestampToSeconds(input);
    return ts !== null && ts > 0 ? ts : null;
  }

  const hmsMatch = input.match(
    /^(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes))?\s*(?:(\d+)\s*(?:s|sec|secs|second|seconds))?$/
  );
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const h = parseFloat(hmsMatch[1] || "0");
    const m = parseFloat(hmsMatch[2] || "0");
    const s = parseFloat(hmsMatch[3] || "0");
    const total = Math.round(h * 3600 + m * 60 + s);
    return total > 0 && total <= 86400 ? total : null;
  }

  if (/^\d+$/.test(input)) {
    const minsOrSecs = parseInt(input, 10);
    // Treat small bare integers (<= 600) as minutes (e.g. "120" -> 2 hours), larger as seconds
    const total = minsOrSecs <= 600 ? minsOrSecs * 60 : minsOrSecs;
    return total > 0 && total <= 86400 ? total : null;
  }

  return null;
}

/**
 * Formats seconds into compact playback timestamp ("4:15" or "1:23:05").
 */
export function formatSecondsTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;

  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Formats a duration into a compact readable badge ("22m", "2h 15m", "45s").
 */
export function formatHumanDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.round(totalSeconds));
  if (clamped < 60) return `${clamped}s`;
  const hours = Math.floor(clamped / 3600);
  const mins = Math.round((clamped % 3600) / 60);
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${mins}m`;
}

function cleanChapterTitle(rawTitle: string, fallbackIndex: number): string {
  const cleaned = rawTitle
    .replace(/^[\s\-–—:|•*.\])>]+/, "")
    .replace(/[\s\-–—:|(\[]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return `Lesson ${fallbackIndex}`;
  return cleaned.slice(0, LIMITS.LESSON_TITLE);
}

/**
 * Extracts chronological chapter timestamps from YouTube video descriptions
 * or pasted outline text. Supports timestamps at the start or end of lines.
 */
export function parseChaptersFromText(
  text: string,
  totalDurationSeconds?: number
): RawVideoChapter[] {
  if (!text || typeof text !== "string") return [];

  const lines = text.split(/\r?\n/);
  const extracted: Array<{ startSeconds: number; title: string }> = [];
  const tsPattern = /(?:^|[\s[(•*\-])((?:\d{1,2}:)?\d{1,3}:\d{2})(?=[\s\])\-–—:|.]|$)/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^https?:\/\//i.test(line)) continue;

    // Strip optional numbered list prefix like "1. 00:00 Intro" or "01) 05:20 Topic"
    const deNumbered = line.replace(/^\s*(?:\d{1,3}[.)]\s+|[•*\-]\s+)/, "");
    const match = deNumbered.match(tsPattern);
    if (!match || !match[1]) continue;

    const seconds = parseTimestampToSeconds(match[1]);
    if (seconds === null) continue;
    if (
      typeof totalDurationSeconds === "number" &&
      totalDurationSeconds > 10 &&
      seconds >= totalDurationSeconds - 3
    ) {
      continue;
    }

    const matchIndex = match.index ?? 0;
    const before = deNumbered.slice(0, matchIndex);
    const after = deNumbered.slice(matchIndex + match[0].length);
    const candidateTitle = after.trim().length >= 2 ? after : before;

    extracted.push({
      startSeconds: seconds,
      title: candidateTitle,
    });
  }

  if (extracted.length === 0) return [];

  // Sort chronologically and keep first distinct timestamp per second
  extracted.sort((a, b) => a.startSeconds - b.startSeconds);
  const deduped: Array<{ startSeconds: number; title: string }> = [];
  for (const item of extracted) {
    const last = deduped[deduped.length - 1];
    if (last && Math.abs(last.startSeconds - item.startSeconds) < 2) {
      if (!last.title && item.title) last.title = item.title;
      continue;
    }
    deduped.push(item);
  }

  // Ensure an intro chapter exists at 0:00 when first timestamp starts noticeably later
  if (deduped[0] && deduped[0].startSeconds >= 15) {
    deduped.unshift({ startSeconds: 0, title: "Course Overview & Setup" });
  }

  return deduped.map((item, idx) => {
    const nextStart = deduped[idx + 1]?.startSeconds;
    const endSeconds =
      typeof nextStart === "number"
        ? nextStart
        : typeof totalDurationSeconds === "number" && totalDurationSeconds > item.startSeconds
          ? totalDurationSeconds
          : undefined;

    return {
      title: cleanChapterTitle(item.title, idx + 1),
      startSeconds: item.startSeconds,
      ...(typeof endSeconds === "number" ? { endSeconds } : {}),
    };
  });
}

/**
 * Deterministically divides a continuous long video (without creator chapters)
 * into balanced bite-sized study checkpoints covering the full duration.
 */
export function generateEvenStudySegments(
  videoTitle: string,
  totalDurationSeconds: number,
  targetMinutes = 20
): RawVideoChapter[] {
  if (!Number.isFinite(totalDurationSeconds) || totalDurationSeconds <= 0) {
    return [
      {
        title: cleanChapterTitle(videoTitle, 1),
        startSeconds: 0,
      },
    ];
  }

  const targetSec = Math.max(5 * 60, Math.min(60 * 60, Math.round(targetMinutes * 60)));
  if (totalDurationSeconds <= targetSec * 1.35) {
    return [
      {
        title: cleanChapterTitle(videoTitle, 1),
        startSeconds: 0,
        endSeconds: Math.round(totalDurationSeconds),
      },
    ];
  }

  const count = Math.min(40, Math.max(2, Math.round(totalDurationSeconds / targetSec)));
  const step = totalDurationSeconds / count;
  const baseLabel = videoTitle
    .replace(/\|.*$/, "")
    .replace(/\[.*?\]|\(.*?\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);

  const segments: RawVideoChapter[] = [];
  for (let i = 0; i < count; i++) {
    const startSeconds = Math.round(i * step);
    const endSeconds =
      i === count - 1 ? Math.round(totalDurationSeconds) : Math.round((i + 1) * step);
    const suffix = i === 0 ? "Foundations" : i === count - 1 ? "Wrap-Up" : "Module";
    const title = baseLabel ? `Part ${i + 1}: ${baseLabel} (${suffix})` : `Study Session ${i + 1}`;
    segments.push({
      title: title.slice(0, LIMITS.LESSON_TITLE),
      startSeconds,
      endSeconds,
    });
  }

  return segments;
}

function summarizeGroupTitle(titles: string[]): string {
  const clean = titles.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return "Study Module";
  if (clean.length === 1) return clean[0]!.slice(0, LIMITS.LESSON_TITLE);
  if (clean.length === 2) {
    return `${clean[0]} & ${clean[1]}`.slice(0, LIMITS.LESSON_TITLE);
  }
  const combined = `${clean[0]} -> ${clean[clean.length - 1]} (${clean.length} topics)`;
  return combined.slice(0, LIMITS.LESSON_TITLE);
}

/**
 * Transforms raw video chapters (or unchaptered duration) into an optimal learning
 * playlist tailored to the requested pacing mode.
 */
export function buildTimedStudyPlan(
  rawChapters: RawVideoChapter[],
  totalDurationSeconds: number,
  videoTitle: string,
  mode: StudyPacingMode = "smart"
): PlannedStudySegment[] {
  const safeDuration =
    Number.isFinite(totalDurationSeconds) && totalDurationSeconds > 0
      ? Math.round(totalDurationSeconds)
      : 0;

  // Fallback when video has 0 or 1 chapter
  if (!rawChapters || rawChapters.length <= 1) {
    if (safeDuration > 0) {
      const targetMin = mode === "sprint" ? 10 : mode === "deep" ? 45 : 20;
      return generateEvenStudySegments(videoTitle, safeDuration, targetMin).map((seg) => ({
        ...seg,
        durationSeconds:
          typeof seg.endSeconds === "number" ? seg.endSeconds - seg.startSeconds : undefined,
        chapterCount: 1,
      }));
    }

    const single = rawChapters?.[0];
    return [
      {
        title: single?.title || cleanChapterTitle(videoTitle, 1),
        startSeconds: single?.startSeconds ?? 0,
        ...(typeof single?.endSeconds === "number" ? { endSeconds: single.endSeconds } : {}),
        chapterCount: 1,
      },
    ];
  }

  // Normalize chronological boundaries
  const normalized: PlannedStudySegment[] = rawChapters.map((ch, idx) => {
    const next = rawChapters[idx + 1];
    const startSeconds = Math.max(0, Math.round(ch.startSeconds));
    const derivedEnd =
      typeof ch.endSeconds === "number" && ch.endSeconds > startSeconds
        ? Math.round(ch.endSeconds)
        : next && next.startSeconds > startSeconds
          ? Math.round(next.startSeconds)
          : safeDuration > startSeconds
            ? safeDuration
            : undefined;
    const durationSeconds =
      typeof derivedEnd === "number" ? Math.max(1, derivedEnd - startSeconds) : undefined;

    return {
      title: cleanChapterTitle(ch.title, idx + 1),
      startSeconds,
      ...(typeof derivedEnd === "number" ? { endSeconds: derivedEnd } : {}),
      ...(typeof durationSeconds === "number" ? { durationSeconds } : {}),
      chapterCount: 1,
    };
  });

  if (mode === "chapters") {
    return normalized;
  }

  const cfg = MODE_CONFIG[mode];

  // Step 1: Split oversized single chapters into digestible sub-parts
  type AnnotatedSegment = PlannedStudySegment & { isSplitPart?: boolean };
  const splitExpanded: AnnotatedSegment[] = [];
  for (const ch of normalized) {
    if (
      typeof ch.durationSeconds === "number" &&
      typeof ch.endSeconds === "number" &&
      ch.durationSeconds > cfg.splitAboveSeconds
    ) {
      const parts = Math.max(2, Math.round(ch.durationSeconds / cfg.targetSeconds));
      const step = ch.durationSeconds / parts;
      for (let i = 0; i < parts; i++) {
        const s = Math.round(ch.startSeconds + i * step);
        const e = i === parts - 1 ? ch.endSeconds : Math.round(ch.startSeconds + (i + 1) * step);
        splitExpanded.push({
          title: `${ch.title} (Part ${i + 1}/${parts})`.slice(0, LIMITS.LESSON_TITLE),
          startSeconds: s,
          endSeconds: e,
          durationSeconds: Math.max(1, e - s),
          chapterCount: 1,
          isSplitPart: true,
        });
      }
    } else {
      splitExpanded.push(ch);
    }
  }

  // Step 2: Greedily group consecutive micro-chapters until reaching study pacing target
  const grouped: PlannedStudySegment[] = [];
  let bucket: AnnotatedSegment[] = [];

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const first = bucket[0]!;
    const last = bucket[bucket.length - 1]!;
    const durationSeconds =
      typeof last.endSeconds === "number"
        ? Math.max(1, last.endSeconds - first.startSeconds)
        : undefined;

    grouped.push({
      title: summarizeGroupTitle(bucket.map((b) => b.title)),
      startSeconds: first.startSeconds,
      ...(typeof last.endSeconds === "number" ? { endSeconds: last.endSeconds } : {}),
      ...(typeof durationSeconds === "number" ? { durationSeconds } : {}),
      chapterCount: bucket.length,
    });
    bucket = [];
  };

  for (const item of splitExpanded) {
    if (bucket.length === 0) {
      bucket.push(item);
      continue;
    }

    // Keep split mega-chapter parts self-contained rather than blending into adjacent topics
    if (item.isSplitPart || bucket.some((b) => b.isSplitPart)) {
      flushBucket();
      bucket.push(item);
      continue;
    }

    const bucketStart = bucket[0]!.startSeconds;
    const currentLast = bucket[bucket.length - 1]!;
    const currentDur =
      typeof currentLast.endSeconds === "number"
        ? currentLast.endSeconds - bucketStart
        : bucket.length * 180;
    const itemDur = item.durationSeconds ?? 180;
    const candidateDur =
      typeof item.endSeconds === "number" ? item.endSeconds - bucketStart : currentDur + itemDur;

    if (
      candidateDur <= cfg.maxSeconds &&
      (currentDur < cfg.minSeconds || (itemDur <= 240 && candidateDur <= cfg.targetSeconds))
    ) {
      bucket.push(item);
    } else {
      flushBucket();
      bucket.push(item);
    }
  }
  flushBucket();

  return grouped;
}
