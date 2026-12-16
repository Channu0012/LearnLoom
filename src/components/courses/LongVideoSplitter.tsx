"use client";

// ---------------------------------------------------------------------------
// LongVideoSplitter — Converts 2h to 10h Mega-Videos into Structured Courses
// Extracts YouTube chapters, computes Smart Bite-Sized Study Plans, and outputs
// timestamped LessonInput segments ready for distraction-free study.
// ---------------------------------------------------------------------------
import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { LIMITS, extractYouTubeId, youtubeThumbnail } from "@/lib/constants";
import type { LessonInput } from "@/lib/types";
import {
  buildTimedStudyPlan,
  formatHumanDuration,
  formatSecondsTimestamp,
  parseChaptersFromText,
  parseDurationInputToSeconds,
  type RawVideoChapter,
  type StudyPacingMode,
} from "@/lib/videoChapters";

interface AnalyzedVideoData {
  videoId: string;
  title: string;
  channelName: string;
  channelUrl: string;
  thumbnailUrl: string;
  durationSeconds: number;
  chapters: RawVideoChapter[];
  source: "native" | "description" | "api" | "oembed";
  descriptionSnippet?: string;
}

interface DraftSegment {
  key: string;
  title: string;
  startSeconds: number;
  endSeconds?: number;
  durationSeconds?: number;
  chapterCount: number;
  included: boolean;
}

interface LongVideoSplitterProps {
  initialUrl?: string;
  onApplyPlan: (_payload: {
    videoId: string;
    videoTitle: string;
    channelName?: string;
    channelUrl?: string;
    thumbnailUrl: string;
    descriptionSnippet?: string;
    lessons: LessonInput[];
  }) => void;
}

const PACING_MODES: Array<{
  id: StudyPacingMode;
  label: string;
  hint: string;
  badge?: string;
}> = [
  { id: "smart", label: "Smart Study Plan", hint: "~20m modules", badge: "Best" },
  { id: "chapters", label: "Exact Chapters", hint: "Original markers" },
  { id: "sprint", label: "Quick Sprint", hint: "~10m sessions" },
  { id: "deep", label: "Deep Focus", hint: "~45m blocks" },
];

export function LongVideoSplitter({ initialUrl, onApplyPlan }: LongVideoSplitterProps) {
  const [videoUrl, setVideoUrl] = useState(initialUrl ?? "");
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState("");
  const [analyzed, setAnalyzed] = useState<AnalyzedVideoData | null>(null);

  // Study plan controls
  const [pacingMode, setPacingMode] = useState<StudyPacingMode>("smart");
  const [customDurationText, setCustomDurationText] = useState("");
  const [customChaptersText, setCustomChaptersText] = useState("");
  const [showCustomDrawer, setShowCustomDrawer] = useState(false);

  // Editable segment preview
  const [segments, setSegments] = useState<DraftSegment[]>([]);
  const [appliedBanner, setAppliedBanner] = useState("");
  const autoTriggeredRef = useRef(false);

  // Compute active duration (extracted or user override)
  const effectiveDurationSeconds = useMemo(() => {
    const manual = parseDurationInputToSeconds(customDurationText);
    if (manual && manual > 0) return manual;
    return analyzed?.durationSeconds ?? 0;
  }, [customDurationText, analyzed?.durationSeconds]);

  // Compute raw chapters (custom pasted text overrides auto-extracted when present)
  const activeRawChapters = useMemo(() => {
    if (customChaptersText.trim()) {
      const parsed = parseChaptersFromText(
        customChaptersText,
        effectiveDurationSeconds || undefined
      );
      if (parsed.length > 0) return parsed;
    }
    return analyzed?.chapters ?? [];
  }, [customChaptersText, analyzed?.chapters, effectiveDurationSeconds]);

  // Rebuild interactive segments whenever inputs or pacing change
  useEffect(() => {
    if (!analyzed) {
      setSegments([]);
      return;
    }

    const planned = buildTimedStudyPlan(
      activeRawChapters,
      effectiveDurationSeconds,
      analyzed.title,
      pacingMode
    );

    setSegments(
      planned.map((seg, idx) => ({
        key: `seg-${idx}-${seg.startSeconds}`,
        title: seg.title,
        startSeconds: seg.startSeconds,
        endSeconds: seg.endSeconds,
        durationSeconds: seg.durationSeconds,
        chapterCount: seg.chapterCount,
        included: true,
      }))
    );
  }, [analyzed, activeRawChapters, effectiveDurationSeconds, pacingMode]);

  const handleAnalyze = useCallback(
    async (overrideUrl?: string) => {
      const raw = (typeof overrideUrl === "string" ? overrideUrl : videoUrl).trim();
      setError("");
      setAppliedBanner("");

      if (!raw) {
        setError("Paste a long-form YouTube video link (for example a 2-hour or 5-hour course).");
        return;
      }

      const videoId = extractYouTubeId(raw);
      if (!videoId) {
        setError(
          "Please paste a valid YouTube video URL (youtube.com/watch?v=... or youtu.be/...)."
        );
        return;
      }

      setAnalyzing(true);
      try {
        const res = await fetch(`/api/youtube/chapters?url=${encodeURIComponent(raw)}`);
        const data = (await res.json()) as AnalyzedVideoData & {
          error?: string;
          blocked?: boolean;
        };

        if (!res.ok || data.error || data.blocked || !data.videoId) {
          setError(
            data.error ||
              "Unable to analyze this video. Ensure it is public, educational, and embeddable."
          );
          setAnalyzed(null);
          return;
        }

        setAnalyzed(data);
        setCustomChaptersText("");
        setCustomDurationText(
          data.durationSeconds > 0 ? formatSecondsTimestamp(data.durationSeconds) : ""
        );
        // If YouTube returned zero chapters and zero duration (e.g. oEmbed fallback), open custom controls cleanly
        setShowCustomDrawer(data.chapters.length === 0);
        // Default to Exact Chapters when creator already has nicely sized 8-35 chapters, else Smart Plan
        if (data.chapters.length >= 4 && data.chapters.length <= 28 && data.durationSeconds > 0) {
          const avgSec = data.durationSeconds / data.chapters.length;
          setPacingMode(avgSec >= 600 && avgSec <= 2400 ? "chapters" : "smart");
        } else {
          setPacingMode("smart");
        }
      } catch {
        setError("Network error while analyzing video chapters. Please try again.");
      } finally {
        setAnalyzing(false);
      }
    },
    [videoUrl]
  );

  // Auto-analyze when pre-populated via ?url= redirect
  useEffect(() => {
    if (initialUrl && !autoTriggeredRef.current && extractYouTubeId(initialUrl)) {
      autoTriggeredRef.current = true;
      setVideoUrl(initialUrl);
      handleAnalyze(initialUrl);
    }
  }, [initialUrl, handleAnalyze]);

  const includedSegments = useMemo(() => segments.filter((s) => s.included), [segments]);

  const telemetry = useMemo(() => {
    const count = includedSegments.length;
    const totalSegSec = includedSegments.reduce((acc, s) => acc + (s.durationSeconds || 0), 0);
    const totalSec = effectiveDurationSeconds || totalSegSec;
    const avgSec = count > 0 && totalSec > 0 ? Math.round(totalSec / count) : 0;
    const studyDays = Math.max(1, Math.ceil(count / 2));
    return { count, totalSec, avgSec, studyDays };
  }, [includedSegments, effectiveDurationSeconds]);

  const toggleSegment = (key: string) => {
    setSegments((prev) => prev.map((s) => (s.key === key ? { ...s, included: !s.included } : s)));
  };

  const updateSegmentTitle = (key: string, nextTitle: string) => {
    setSegments((prev) =>
      prev.map((s) =>
        s.key === key ? { ...s, title: nextTitle.slice(0, LIMITS.LESSON_TITLE) } : s
      )
    );
  };

  const handleApplyToCurriculum = () => {
    if (!analyzed || includedSegments.length === 0) return;

    const thumb = analyzed.thumbnailUrl || youtubeThumbnail(analyzed.videoId);
    const lessons: LessonInput[] = includedSegments.map((seg, idx) => ({
      tempId: `tmp-ch-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      youtubeId: analyzed.videoId,
      title: (seg.title.trim() || `Lesson ${idx + 1}`).slice(0, LIMITS.LESSON_TITLE),
      thumbnailUrl: thumb,
      startSeconds: seg.startSeconds,
      ...(typeof seg.endSeconds === "number" ? { endSeconds: seg.endSeconds } : {}),
      ...(typeof seg.durationSeconds === "number" ? { durationSeconds: seg.durationSeconds } : {}),
    }));

    onApplyPlan({
      videoId: analyzed.videoId,
      videoTitle: analyzed.title,
      channelName: analyzed.channelName,
      channelUrl: analyzed.channelUrl,
      thumbnailUrl: thumb,
      descriptionSnippet: analyzed.descriptionSnippet,
      lessons,
    });

    setAppliedBanner(
      `Converted "${analyzed.title}" into ${lessons.length} bite-sized playlist lesson${lessons.length === 1 ? "" : "s"} below.`
    );
  };

  return (
    <div className="space-y-4">
      <div className="p-3.5 rounded-xl bg-teal-500/8 border border-teal-500/25 flex items-start gap-2.5">
        <span className="w-7 h-7 rounded-lg bg-teal-500/15 text-teal-600 dark:text-teal-400 flex items-center justify-center flex-shrink-0 mt-0.5">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
        </span>
        <div className="text-xs font-body text-foreground/90 leading-relaxed">
          <p className="font-heading font-bold text-teal-700 dark:text-teal-300">
            Turn any 2h–10h full course video into a structured lesson playlist
          </p>
          <p className="text-muted-foreground mt-0.5">
            Automatically detects chapters &amp; builds balanced study sessions with exact start/end
            playback timestamps and per-module quizzes.
          </p>
        </div>
      </div>

      {/* URL Input + Analyze Button */}
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id="long-video-url-input"
          type="url"
          value={videoUrl}
          onChange={(e) => {
            setVideoUrl(e.target.value);
            if (error) setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              handleAnalyze();
            }
          }}
          placeholder="Paste 2h–10h YouTube course video URL (e.g. youtube.com/watch?v=...)"
          className={`input flex-1 min-h-[48px] ${error ? "error" : ""}`}
          aria-label="Long-form YouTube video URL"
        />
        <button
          type="button"
          onClick={() => handleAnalyze()}
          disabled={analyzing || !videoUrl.trim()}
          className="btn-accent px-5 py-3 min-h-[48px] whitespace-nowrap flex-shrink-0 inline-flex items-center justify-center gap-2 font-heading font-bold cursor-pointer active:scale-95"
        >
          {analyzing ? (
            <>
              <svg className="animate-spin h-4 w-4 text-white" viewBox="0 0 24 24" fill="none">
                <circle
                  className="opacity-25"
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="currentColor"
                  strokeWidth="4"
                />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
              </svg>
              <span>Analyzing Chapters…</span>
            </>
          ) : (
            <>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="8" y1="6" x2="21" y2="6" />
                <line x1="8" y1="12" x2="21" y2="12" />
                <line x1="8" y1="18" x2="21" y2="18" />
                <polyline points="3 6 4 7 6 5" />
                <polyline points="3 12 4 13 6 11" />
                <polyline points="3 18 4 19 6 17" />
              </svg>
              <span>Split Into Playlist</span>
            </>
          )}
        </button>
      </div>

      {error && (
        <div
          className="p-3.5 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs font-body flex items-start gap-2"
          role="alert"
        >
          <span className="font-medium leading-relaxed">{error}</span>
        </div>
      )}

      {appliedBanner && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300 text-xs font-heading font-semibold flex items-center gap-2">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            aria-hidden="true"
          >
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
          </svg>
          <span>{appliedBanner}</span>
        </div>
      )}

      {/* Analyzed Study Plan Builder */}
      {analyzed && (
        <div className="rounded-2xl border border-border bg-muted/30 p-4 sm:p-5 space-y-4">
          {/* Video Summary Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-border/70">
            <div className="flex items-center gap-3 min-w-0">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={analyzed.thumbnailUrl || youtubeThumbnail(analyzed.videoId)}
                alt={analyzed.title}
                className="w-20 h-12 object-cover rounded-lg border border-border flex-shrink-0 bg-muted"
              />
              <div className="min-w-0">
                <h3 className="font-heading font-bold text-sm text-foreground line-clamp-1">
                  {analyzed.title}
                </h3>
                <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] font-body text-muted-foreground">
                  {analyzed.channelName && <span>{analyzed.channelName}</span>}
                  {effectiveDurationSeconds > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-primary-500/10 text-primary-600 dark:text-primary-400 font-mono font-bold">
                      {formatHumanDuration(effectiveDurationSeconds)} total
                    </span>
                  )}
                  <span className="px-2 py-0.5 rounded-full bg-teal-500/10 text-teal-700 dark:text-teal-300 font-semibold">
                    {activeRawChapters.length > 0
                      ? `${activeRawChapters.length} chapters detected`
                      : "Auto-paced split"}
                  </span>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowCustomDrawer((prev) => !prev)}
              className="text-xs font-heading font-semibold text-primary-600 dark:text-primary-400 hover:underline self-start sm:self-center cursor-pointer whitespace-nowrap"
            >
              {showCustomDrawer ? "Hide Timestamp Editor" : "Paste Timestamps / Edit Duration"}
            </button>
          </div>

          {/* Optional Paste Timestamps / Manual Duration Controls */}
          {showCustomDrawer && (
            <div className="p-3.5 rounded-xl bg-card border border-border/80 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                <div>
                  <label
                    htmlFor="custom-duration-input"
                    className="block text-[11px] font-heading font-bold text-foreground mb-1"
                  >
                    Total Video Length
                  </label>
                  <input
                    id="custom-duration-input"
                    type="text"
                    value={customDurationText}
                    onChange={(e) => setCustomDurationText(e.target.value)}
                    placeholder="e.g. 2h 30m or 4:15:00"
                    className="input text-xs min-h-[40px]"
                  />
                </div>
                <div className="sm:col-span-2 text-[11px] text-muted-foreground font-body leading-relaxed">
                  {analyzed.chapters.length === 0
                    ? "No chapters were embedded in this video's description. Enter the video length above for balanced automatic sessions, or paste timestamps copied from YouTube below."
                    : "Override duration or paste refined chapter timestamps below to regenerate your study playlist."}
                </div>
              </div>

              <div>
                <label
                  htmlFor="custom-chapters-input"
                  className="block text-[11px] font-heading font-bold text-foreground mb-1"
                >
                  Paste Timestamps (optional — copied from YouTube description or pinned comment)
                </label>
                <textarea
                  id="custom-chapters-input"
                  value={customChaptersText}
                  onChange={(e) => setCustomChaptersText(e.target.value)}
                  rows={4}
                  placeholder={
                    "00:00 Course Introduction\n24:15 Core Architecture\n1:10:30 Real-World Project"
                  }
                  className="w-full p-2.5 rounded-xl border border-border bg-background text-foreground font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary-500"
                />
              </div>
            </div>
          )}

          {/* Study Pacing Selector */}
          <div>
            <p className="text-xs font-heading font-bold text-foreground mb-2">
              Choose Learning Plan Pacing
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {PACING_MODES.map((m) => {
                const active = pacingMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setPacingMode(m.id)}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer min-h-[52px] ${
                      active
                        ? "bg-primary-600/12 border-primary-500 text-foreground shadow-xs ring-1 ring-primary-500/30"
                        : "bg-card border-border/80 text-muted-foreground hover:text-foreground hover:border-border"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-heading font-bold text-xs text-foreground">
                        {m.label}
                      </span>
                      {m.badge && (
                        <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-teal-500 text-white font-bold uppercase">
                          {m.badge}
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] font-body text-muted-foreground mt-0.5">{m.hint}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Study Plan Metrics Banner */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-card border border-border text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-heading font-semibold text-foreground">
              <span>{telemetry.count} Structured Lessons</span>
              {telemetry.avgSec > 0 && (
                <>
                  <span className="text-muted-foreground">·</span>
                  <span className="text-teal-600 dark:text-teal-400">
                    ~{formatHumanDuration(telemetry.avgSec)} / lesson avg
                  </span>
                </>
              )}
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground font-body">
                ~{telemetry.studyDays} {telemetry.studyDays === 1 ? "day" : "days"} at 2 lessons/day
              </span>
            </div>
          </div>

          {/* Interactive Lesson Segments Preview */}
          <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
            {segments.map((seg, idx) => (
              <div
                key={seg.key}
                className={`flex items-center gap-2.5 p-2.5 rounded-xl border transition-opacity ${
                  seg.included
                    ? "bg-card border-border/80"
                    : "bg-muted/40 border-border/40 opacity-50"
                }`}
              >
                <input
                  type="checkbox"
                  checked={seg.included}
                  onChange={() => toggleSegment(seg.key)}
                  className="w-4 h-4 accent-primary-600 rounded cursor-pointer flex-shrink-0"
                  aria-label={`Include module ${idx + 1}: ${seg.title}`}
                />

                <span className="text-[11px] font-mono font-bold px-2 py-1 rounded-md bg-muted text-foreground/80 whitespace-nowrap flex-shrink-0">
                  {formatSecondsTimestamp(seg.startSeconds)}
                  {typeof seg.endSeconds === "number"
                    ? `–${formatSecondsTimestamp(seg.endSeconds)}`
                    : ""}
                </span>

                <input
                  type="text"
                  value={seg.title}
                  onChange={(e) => updateSegmentTitle(seg.key, e.target.value)}
                  maxLength={LIMITS.LESSON_TITLE}
                  className="flex-1 min-w-0 bg-transparent border-b border-transparent focus:border-primary-500 text-xs sm:text-sm font-body text-foreground outline-none py-1"
                  aria-label={`Edit title for split lesson ${idx + 1}`}
                />

                {typeof seg.durationSeconds === "number" && (
                  <span className="text-[11px] font-mono text-teal-600 dark:text-teal-400 font-semibold whitespace-nowrap flex-shrink-0">
                    {formatHumanDuration(seg.durationSeconds)}
                  </span>
                )}
              </div>
            ))}
          </div>

          {/* Primary Apply CTA */}
          <button
            type="button"
            onClick={handleApplyToCurriculum}
            disabled={includedSegments.length === 0}
            className="btn-primary w-full py-3.5 min-h-[48px] text-sm font-heading font-bold inline-flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span>Convert into {includedSegments.length}-Lesson Playlist Curriculum</span>
          </button>
        </div>
      )}
    </div>
  );
}
