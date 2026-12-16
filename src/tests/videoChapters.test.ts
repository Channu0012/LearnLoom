import { describe, it, expect } from "vitest";
import {
  parseTimestampToSeconds,
  parseDurationInputToSeconds,
  formatSecondsTimestamp,
  formatHumanDuration,
  parseChaptersFromText,
  generateEvenStudySegments,
  buildTimedStudyPlan,
} from "../lib/videoChapters";

describe("Long-Form Video Chapter & Study Plan Engine", () => {
  it("parses MM:SS and HH:MM:SS timestamps accurately and rejects invalid ones", () => {
    expect(parseTimestampToSeconds("00:00")).toBe(0);
    expect(parseTimestampToSeconds("05:45")).toBe(345);
    expect(parseTimestampToSeconds("1:30:10")).toBe(5410);
    expect(parseTimestampToSeconds("[02:00:05]")).toBe(7205);
    expect(parseTimestampToSeconds("12:75")).toBeNull();
    expect(parseTimestampToSeconds("1:65:00")).toBeNull();
    expect(parseTimestampToSeconds("not-a-time")).toBeNull();
  });

  it("parses flexible human duration inputs", () => {
    expect(parseDurationInputToSeconds("2h 30m")).toBe(9000);
    expect(parseDurationInputToSeconds("3:15:00")).toBe(11700);
    expect(parseDurationInputToSeconds("90m")).toBe(5400);
    expect(parseDurationInputToSeconds("120")).toBe(7200);
    expect(parseDurationInputToSeconds("0")).toBeNull();
  });

  it("formats timestamps and human durations consistently", () => {
    expect(formatSecondsTimestamp(0)).toBe("0:00");
    expect(formatSecondsTimestamp(65)).toBe("1:05");
    expect(formatSecondsTimestamp(3661)).toBe("1:01:01");

    expect(formatHumanDuration(45)).toBe("45s");
    expect(formatHumanDuration(1200)).toBe("20m");
    expect(formatHumanDuration(7800)).toBe("2h 10m");
  });

  it("extracts creator chapters across varied YouTube description formats", () => {
    const description = `
Full System Design Bootcamp (4 Hours)
Join our community: https://veyskill.in

00:00 - Introduction & Goals
05:30 Caching Strategies
[25:00] Database Sharding & Partitioning
1. 1:10:00 Message Queues (Kafka)
• 2:05:15 Rate Limiting — 2:45:00 Distributed Consensus
    `.trim();

    const chapters = parseChaptersFromText(description, 10800);
    expect(chapters.length).toBe(5);
    expect(chapters[0]).toEqual({
      title: "Introduction & Goals",
      startSeconds: 0,
      endSeconds: 330,
    });
    expect(chapters[1]?.startSeconds).toBe(330);
    expect(chapters[1]?.endSeconds).toBe(1500);
    expect(chapters[2]?.title).toBe("Database Sharding & Partitioning");
    expect(chapters[3]?.title).toBe("Message Queues (Kafka)");
    expect(chapters[4]?.endSeconds).toBe(10800);
  });

  it("inserts an initial 0:00 setup chapter if first parsed marker starts later", () => {
    const chapters = parseChaptersFromText("01:00 Deep Dive\n15:00 Architecture", 1800);
    expect(chapters[0]?.startSeconds).toBe(0);
    expect(chapters[0]?.endSeconds).toBe(60);
    expect(chapters[1]?.title).toBe("Deep Dive");
  });

  it("splits unchaptered long videos into balanced bite-sized study sessions", () => {
    // 2 hour video -> target 20m -> ~6 sessions covering full 0..7200s
    const segments = generateEvenStudySegments("Complete Next.js Course", 7200, 20);
    expect(segments.length).toBe(6);
    expect(segments[0]?.startSeconds).toBe(0);
    expect(segments[segments.length - 1]?.endSeconds).toBe(7200);
  });

  it("smartly merges micro-chapters and splits mega-chapters in Smart Study Plan mode", () => {
    const raw = [
      { title: "Welcome", startSeconds: 0 },
      { title: "Install Node", startSeconds: 120 },
      { title: "Create Repo", startSeconds: 300 },
      { title: "Folder Layout", startSeconds: 480 },
      { title: "Routing Basics", startSeconds: 780 },
      // 90-minute mega block (900 -> 6300)
      { title: "Full Stack Auth & Payments", startSeconds: 900 },
    ];

    const exact = buildTimedStudyPlan(raw, 6300, "Mega Course", "chapters");
    expect(exact.length).toBe(6);

    const smart = buildTimedStudyPlan(raw, 6300, "Mega Course", "smart");
    // The 5 short chapters (0..900s = 15m) merge into 1 cohesive intro module,
    // and the 90m block (5400s > 40m threshold) splits into 5 digestible parts (~18m each)
    expect(smart[0]?.chapterCount).toBe(5);
    expect(smart[0]?.startSeconds).toBe(0);
    expect(smart[0]?.endSeconds).toBe(900);
    expect(smart.length).toBeGreaterThan(2);
    expect(smart[smart.length - 1]?.endSeconds).toBe(6300);
    expect(smart.some((s) => s.title.includes("(Part 1/"))).toBe(true);
  });
});
