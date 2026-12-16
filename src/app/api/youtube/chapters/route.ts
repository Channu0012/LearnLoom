// ---------------------------------------------------------------------------
// GET /api/youtube/chapters?url=<youtubeUrl>
// Extracts video metadata, duration, and chapter timestamps from long-form
// YouTube videos via watch HTML (native chapter markers + description parser),
// official YouTube Data API v3 fallback, and oEmbed fallback.
// ---------------------------------------------------------------------------
import { type NextRequest, NextResponse } from "next/server";
import { extractYouTubeId } from "@/lib/constants";
import { validateEducationalContent } from "@/lib/contentFilter";
import { checkRateLimitDistributed } from "@/lib/serverSecurity";
import { parseChaptersFromText, type RawVideoChapter } from "@/lib/videoChapters";
import type { OEmbedResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

interface ChapterExtractionResult {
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

function parseIsoDurationToSeconds(iso: string): number {
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return 0;
  const h = parseInt(match[1] || "0", 10);
  const m = parseInt(match[2] || "0", 10);
  const s = parseInt(match[3] || "0", 10);
  return Math.max(0, h * 3600 + m * 60 + s);
}

/**
 * Extracts a brace-balanced JSON object assigned to a global variable inside YouTube HTML.
 */
function extractAssignedJsonObject(html: string, varName: string): Record<string, unknown> | null {
  const markers = [
    `var ${varName} = `,
    `window["${varName}"] = `,
    `window['${varName}'] = `,
    `${varName} = `,
  ];

  let startIdx = -1;
  for (const marker of markers) {
    const pos = html.indexOf(marker);
    if (pos !== -1) {
      const bracePos = html.indexOf("{", pos + marker.length);
      if (bracePos !== -1 && bracePos - (pos + marker.length) < 16) {
        startIdx = bracePos;
        break;
      }
    }
  }
  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(html.length, startIdx + 2_500_000);

  for (let i = startIdx; i < limit; i++) {
    const ch = html[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(startIdx, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

function readYtText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const obj = node as Record<string, unknown>;
  if (typeof obj.simpleText === "string") return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((r) =>
        r && typeof r === "object" && typeof (r as Record<string, unknown>).text === "string"
          ? ((r as Record<string, unknown>).text as string)
          : ""
      )
      .join("");
  }
  if (typeof obj.content === "string") return obj.content;
  return "";
}

/**
 * Extracts YouTube native ChapterRenderer / macroMarkersListItemRenderer nodes.
 */
function extractNativeChaptersFromYtData(
  ytData: unknown,
  totalDurationSeconds: number
): RawVideoChapter[] {
  const found: Array<{ title: string; startSeconds: number }> = [];
  const visited = new Set<unknown>();

  function walk(node: unknown, depth = 0) {
    if (!node || typeof node !== "object" || depth > 25 || visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const obj = node as Record<string, unknown>;
    const candidate = (obj.chapterRenderer || obj.macroMarkersListItemRenderer) as
      Record<string, unknown> | undefined;

    if (candidate && typeof candidate === "object") {
      const title = readYtText(candidate.title).trim();
      const startMsRaw =
        candidate.timeRangeStartMillis ??
        (candidate.onTap as Record<string, Record<string, unknown>> | undefined)?.watchEndpoint
          ?.startTimeSeconds;

      let startSeconds: number | null = null;
      if (typeof startMsRaw === "number" && Number.isFinite(startMsRaw)) {
        startSeconds =
          candidate.timeRangeStartMillis !== undefined
            ? Math.round(startMsRaw / 1000)
            : Math.round(startMsRaw);
      } else if (typeof startMsRaw === "string" && /^\d+$/.test(startMsRaw)) {
        startSeconds = Math.round(parseInt(startMsRaw, 10) / 1000);
      }

      if (title && startSeconds !== null && startSeconds >= 0) {
        found.push({ title: title.slice(0, 120), startSeconds });
      }
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") walk(val, depth + 1);
    }
  }

  walk(ytData);
  if (found.length < 2) return [];

  found.sort((a, b) => a.startSeconds - b.startSeconds);
  const deduped: typeof found = [];
  for (const item of found) {
    const last = deduped[deduped.length - 1];
    if (last && Math.abs(last.startSeconds - item.startSeconds) < 2) continue;
    deduped.push(item);
  }

  return deduped.map((item, idx) => {
    const nextStart = deduped[idx + 1]?.startSeconds;
    const endSeconds =
      typeof nextStart === "number"
        ? nextStart
        : totalDurationSeconds > item.startSeconds
          ? totalDurationSeconds
          : undefined;
    return {
      title: item.title,
      startSeconds: item.startSeconds,
      ...(typeof endSeconds === "number" ? { endSeconds } : {}),
    };
  });
}

function cleanDescriptionSnippet(desc: string): string {
  const lines = desc
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^https?:\/\//i.test(l) && !/^\d{1,2}:\d{2}/.test(l));
  return lines.slice(0, 3).join(" ").slice(0, 320);
}

async function fetchViaYouTubeDataApi(videoId: string): Promise<ChapterExtractionResult | null> {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  if (!apiKey) return null;

  try {
    const res = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`,
      { cache: "no-store" }
    );
    if (!res.ok) return null;

    const payload = (await res.json()) as {
      items?: Array<{
        snippet?: {
          title?: string;
          channelTitle?: string;
          channelId?: string;
          description?: string;
        };
        contentDetails?: { duration?: string };
      }>;
    };

    const item = payload.items?.[0];
    if (!item?.snippet) return null;

    const title = item.snippet.title?.trim() || "Untitled Course";
    const channelName = item.snippet.channelTitle?.trim() || "";
    const channelUrl = item.snippet.channelId
      ? `https://www.youtube.com/channel/${item.snippet.channelId}`
      : "";
    const durationSeconds = item.contentDetails?.duration
      ? parseIsoDurationToSeconds(item.contentDetails.duration)
      : 0;
    const desc = item.snippet.description || "";
    const chapters = parseChaptersFromText(desc, durationSeconds || undefined);

    return {
      videoId,
      title,
      channelName,
      channelUrl,
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      durationSeconds,
      chapters,
      source: "api",
      descriptionSnippet: cleanDescriptionSnippet(desc),
    };
  } catch {
    return null;
  }
}

async function fetchViaWatchHtml(videoId: string): Promise<ChapterExtractionResult | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    const res = await fetch(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
          Cookie: "CONSENT=YES+cb.20210328-17-p0.en+FX+478;",
        },
        signal: controller.signal,
        cache: "no-store",
      }
    );

    if (!res.ok) return null;
    const html = await res.text();
    const player = extractAssignedJsonObject(html, "ytInitialPlayerResponse");
    if (!player) return null;

    const videoDetails = player.videoDetails as Record<string, unknown> | undefined;
    if (!videoDetails) return null;

    const title = typeof videoDetails.title === "string" ? videoDetails.title.trim() : "";
    if (!title) return null;

    const channelName = typeof videoDetails.author === "string" ? videoDetails.author.trim() : "";
    const channelId =
      typeof videoDetails.channelId === "string" ? videoDetails.channelId.trim() : "";
    const lengthRaw =
      typeof videoDetails.lengthSeconds === "string"
        ? parseInt(videoDetails.lengthSeconds, 10)
        : typeof videoDetails.lengthSeconds === "number"
          ? videoDetails.lengthSeconds
          : 0;
    const durationSeconds = Number.isFinite(lengthRaw) && lengthRaw > 0 ? Math.round(lengthRaw) : 0;
    const shortDescription =
      typeof videoDetails.shortDescription === "string" ? videoDetails.shortDescription : "";

    const ytData = extractAssignedJsonObject(html, "ytInitialData");
    const nativeChapters = ytData ? extractNativeChaptersFromYtData(ytData, durationSeconds) : [];
    const descriptionChapters = parseChaptersFromText(
      shortDescription,
      durationSeconds || undefined
    );

    const useNative =
      nativeChapters.length >= descriptionChapters.length && nativeChapters.length >= 2;
    const chapters = useNative ? nativeChapters : descriptionChapters;

    return {
      videoId,
      title,
      channelName,
      channelUrl: channelId ? `https://www.youtube.com/channel/${channelId}` : "",
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      durationSeconds,
      chapters,
      source: useNative ? "native" : "description",
      descriptionSnippet: cleanDescriptionSnippet(shortDescription),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function GET(request: NextRequest) {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";

  const rate = await checkRateLimitDistributed(ip, "youtube-chapters", 20, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a moment before analyzing another video." },
      { status: 429, headers: { "Retry-After": String(rate.resetInSeconds) } }
    );
  }

  const { searchParams } = new URL(request.url);
  const inputParam = searchParams.get("url") || searchParams.get("videoId");

  if (!inputParam) {
    return NextResponse.json({ error: "Missing 'url' parameter" }, { status: 400 });
  }

  const lower = inputParam.toLowerCase();
  if (
    lower.includes("music.youtube.com") ||
    lower.includes("list=rd") ||
    lower.includes("list=olak") ||
    lower.includes("list=lm")
  ) {
    return NextResponse.json(
      {
        error:
          "YouTube Music tracks and entertainment mixes cannot be imported. VeySkill is strictly for educational lectures and courses.",
        blocked: true,
        category: "music",
      },
      { status: 422 }
    );
  }

  const videoId = extractYouTubeId(inputParam);
  if (!videoId) {
    return NextResponse.json(
      {
        error:
          "Invalid YouTube video URL. Please paste a watch or youtu.be link (e.g. youtube.com/watch?v=...).",
      },
      { status: 400 }
    );
  }

  let result = await fetchViaWatchHtml(videoId);
  if (!result || (result.durationSeconds === 0 && result.chapters.length === 0)) {
    const apiResult = await fetchViaYouTubeDataApi(videoId);
    if (apiResult) result = apiResult;
  }

  if (!result) {
    try {
      const oembedRes = await fetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`
      );
      if (oembedRes.ok) {
        const oembed = (await oembedRes.json()) as OEmbedResponse;
        result = {
          videoId,
          title: oembed.title?.slice(0, 200) ?? "Untitled Video",
          channelName: oembed.author_name ?? "",
          channelUrl: oembed.author_url ?? "",
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          durationSeconds: 0,
          chapters: [],
          source: "oembed",
        };
      }
    } catch {
      // Handled below
    }
  }

  if (!result) {
    return NextResponse.json(
      {
        error:
          "We couldn't fetch this video. Ensure it is public, embeddable, and the link is correct.",
      },
      { status: 404 }
    );
  }

  // Academic integrity verification
  const filter = validateEducationalContent(
    result.title,
    result.channelName,
    inputParam,
    result.channelUrl
  );
  if (filter.blocked) {
    return NextResponse.json(
      {
        error: filter.reason,
        blocked: true,
        category: filter.category,
      },
      { status: 422 }
    );
  }

  return NextResponse.json(result, {
    headers: {
      "Cache-Control": "public, s-maxage=1800, stale-while-revalidate=86400",
    },
  });
}
