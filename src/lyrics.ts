import type { LyricsScript } from "./settings";

export const PLAYBACK_VARIANT_TOLERANCE_MS = 3_000;
const INTRODUCTION_THRESHOLD_MS = 3_000;
const MIN_LINE_DURATION_MS = 320;
const INSTRUMENTAL_BREAK_ICON = "♪";
const CARRY_OVER_TOLERANCE_MS = 3_000;

export type LyricSegment = {
  startMs: number;
  endMs: number;
  text: string;
  reading?: string;
};

export type LyricsLineText = {
  segments: LyricSegment[];
  background?: LyricSegment[];
};

export type LyricsResultLine = LyricsLineText & {
  startMs: number;
  endMs: number;
  voice: number;
  romanized?: LyricsLineText;
  translation?: string;
};

export type LyricsResult = {
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number | null;
  wordTimed: boolean;
  source?: string;
  lines: LyricsResultLine[];
};

export type LyricLine = {
  timeMs: number;
  endTimeMs: number;
  text: string;
  words: string[];
  voice: number;
  segments?: LyricSegment[];
  background?: LyricSegment[];
  translation?: string;
  romanization?: string;
};

export type LyricsMode = "synced" | "instrumental" | "excluded" | "searching" | "missing" | "error";

export type PlaybackVariant = {
  metadataKey: string;
  durationMs: number | null;
};

type MediaMetadata = {
  hasSession: boolean;
  artist: string;
  title: string;
  durationMs: number | null;
};

export type LyricsDisplay = {
  lines: LyricLine[];
  mode: LyricsMode;
  notice: string;
};

export type LyricsEmptyState = {
  title: string;
};

export function lyricsEmptyState(mode: "error" | "missing"): LyricsEmptyState {
  return { title: mode === "error" ? "Unable to search for lyrics." : "No lyrics found." };
}

export function playbackVariant(media: MediaMetadata): PlaybackVariant | null {
  if (!media.hasSession || !media.title) return null;
  const metadata = normalizeLyricsMetadata(media);
  return {
    metadataKey: `${normalizeTrackField(metadata.artist)}::${normalizeTrackField(metadata.title)}`,
    durationMs: validDuration(media.durationMs),
  };
}

export function isSameCachedVariant(left: PlaybackVariant, right: PlaybackVariant) {
  if (left.metadataKey !== right.metadataKey) return false;
  if (left.durationMs === null || right.durationMs === null) {
    return left.durationMs === right.durationMs;
  }
  return Math.abs(left.durationMs - right.durationMs) <= PLAYBACK_VARIANT_TOLERANCE_MS;
}

export function isSameSong(current: PlaybackVariant | null, next: PlaybackVariant | null) {
  return Boolean(current && next && current.metadataKey === next.metadataKey);
}

export function startsNewPlaybackVariant(
  current: PlaybackVariant | null,
  next: PlaybackVariant | null,
) {
  if (!current || !next) return current !== next;
  if (current.metadataKey !== next.metadataKey) return true;
  if (next.durationMs === null) return false;
  if (current.durationMs === null) return true;
  return Math.abs(current.durationMs - next.durationMs) > PLAYBACK_VARIANT_TOLERANCE_MS;
}

export function variantToken(variant: PlaybackVariant) {
  return `${variant.metadataKey}::${variant.durationMs ?? "unknown"}`;
}

export function normalizeLyricsMetadata(media: Pick<MediaMetadata, "artist" | "title">) {
  const artist = normalizeLyricsArtist(media.artist);
  const title = media.title.trim();
  const normalizedTitle = normalizeLyricsTitle(title);
  const withoutChannel = withoutChannelSuffix(normalizedTitle, artist);
  const cleanTitle = normalizeLyricsTitle(withoutChannel);
  const hasVideoDescriptor =
    normalizedTitle !== asciiBrackets(title).trim() || cleanTitle !== withoutChannel;

  const quoted = cleanTitle.match(/^(.+?)\s*[「『](.+?)[」』]$/);
  if (quoted && isSameChannel(quoted[1], artist)) {
    return { artist: quoted[1].trim(), title: normalizeLyricsTitle(quoted[2].trim()) };
  }

  const combinedTitle = cleanTitle.match(/^(.+?)\s+[-\u2013\u2014]\s+(.+)$/);
  if (!combinedTitle) return { artist, title: normalizeLyricsTitle(unquote(cleanTitle)) };

  const titleArtist = combinedTitle[1].trim();
  const songTitle = normalizeLyricsTitle(
    unquote(withoutChannelSuffix(combinedTitle[2].trim(), titleArtist)),
  );
  if (!hasVideoDescriptor && !isSameChannel(titleArtist, artist)) {
    return { artist, title: cleanTitle };
  }

  return { artist: titleArtist, title: songTitle };
}

export function normalizeDisplayMetadata(media: Pick<MediaMetadata, "artist" | "title">) {
  const metadata = normalizeLyricsMetadata(media);
  return { ...metadata, title: normalizeLyricsTitle(metadata.title) };
}

export function getLocalLyricsNotice(title: string): string | null {
  if (/\binstrumental\b/i.test(title)) return "Instrumental";

  const slowed = /\bslowed(?:\s+down)?\b/i.test(title);
  const reverb = /\breverb(?:erated)?\b/i.test(title);
  if (slowed && reverb) return "Slowed + Reverb - No Lyrics";

  const variants: Array<[RegExp, string]> = [
    [/\bslowed(?:\s+down)?\b/i, "Slowed - No Lyrics"],
    [/\breverb(?:erated)?\b/i, "Reverb - No Lyrics"],
    [/\bremix(?:ed)?\b/i, "Remix - No Lyrics"],
    [/\bsped[\s-]*up\b|\bspeed[\s-]*up\b/i, "Sped Up - No Lyrics"],
    [/\bnightcore\b/i, "Nightcore - No Lyrics"],
    [/\bkaraoke\b/i, "Karaoke - No Lyrics"],
    [/(?:[([\-–—]\s*live\b|\blive\s+(?:at|from|version|session)\b)/i, "Live - No Lyrics"],
    [/\bcover\b/i, "Cover - No Lyrics"],
  ];
  const match = variants.find(([pattern]) => pattern.test(title));
  return match ? match[1] : null;
}

export function selectLyricsDisplay(
  result: LyricsResult | null,
  title: string,
  script: LyricsScript,
  fallbackNotice: string | null = null,
): LyricsDisplay {
  const currentNotice = fallbackNotice ?? getLocalLyricsNotice(title);
  const variantFallback = currentNotice === "Instrumental" ? null : currentNotice;

  if (!result || result.lines.length === 0) {
    if (currentNotice === "Instrumental") {
      return { lines: [], mode: "instrumental", notice: "Instrumental" };
    }
    return {
      lines: [],
      mode: variantFallback ? "excluded" : "missing",
      notice: variantFallback ?? "",
    };
  }

  return { lines: buildLines(result, script), mode: "synced", notice: "" };
}

export const ACTIVE_LINE_BACKWARD_MARGIN_MS = 200;

export function resolveActiveLineIndex(
  lines: Pick<LyricLine, "timeMs">[],
  positionMs: number,
  currentIndex: number,
  isPlaying: boolean,
): number {
  let raw = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].timeMs <= positionMs) {
      raw = index;
    }
  }
  if (!isPlaying) return raw;
  if (currentIndex < 0 || currentIndex >= lines.length) return raw;
  if (raw >= currentIndex) return raw;
  if (raw !== currentIndex - 1) return raw;
  if (positionMs < lines[currentIndex].timeMs - ACTIVE_LINE_BACKWARD_MARGIN_MS) return raw;
  return currentIndex;
}

export const WORD_PROGRESS_BACKWARD_MARGIN_MS = 500;

export function resolveWordPosition(positionMs: number, shownMs: number, isPlaying: boolean) {
  const behind = shownMs - positionMs;
  return isPlaying && behind > 0 && behind < WORD_PROGRESS_BACKWARD_MARGIN_MS
    ? shownMs
    : positionMs;
}

export const SYNC_IDLE_MAX_MS = 250;
const SYNC_WAKE_LEAD_MS = 40;

export function syncIdleDelay(
  lines: Pick<LyricLine, "timeMs" | "segments" | "background">[],
  activeIndex: number,
  positionMs: number,
  playbackRate: number | null,
): number {
  let nextMs = Infinity;
  for (const line of lines) {
    if (line.timeMs > positionMs) nextMs = Math.min(nextMs, line.timeMs);
  }
  const active = lines[activeIndex];
  if (active?.segments) {
    for (const segment of [...active.segments, ...(active.background ?? [])]) {
      if (segment.startMs > positionMs) nextMs = Math.min(nextMs, segment.startMs);
      else if (segment.endMs > positionMs) return 0;
    }
  }
  const rate = playbackRate && playbackRate > 0 ? playbackRate : 1;
  const delayMs = (nextMs - positionMs) / rate - SYNC_WAKE_LEAD_MS;
  return Math.min(SYNC_IDLE_MAX_MS, Math.max(0, delayMs));
}

export function hasRomanization(result: LyricsResult | null | undefined) {
  return Boolean(
    result?.lines.some(
      (line) =>
        line.romanized &&
        foldLineText(joinSegments(line.romanized.segments)) !==
          foldLineText(joinSegments(line.segments)),
    ),
  );
}

export function hasTranslation(result: LyricsResult | null | undefined) {
  return Boolean(result?.lines.some((line) => line.translation));
}

export function carryOverTracks(synced: LyricsResult, previous: LyricsResult | null | undefined) {
  if (!previous) return synced;

  const forward = synced.lines.map((line) => nearestLine(line.startMs, previous.lines));
  const backward = previous.lines.map((line) => nearestLine(line.startMs, synced.lines));
  let carried = false;
  const lines = synced.lines.map((line, index) => {
    const match = forward[index];
    if (match < 0 || backward[match] !== index) return line;
    const earlier = previous.lines[match];
    const carriedLine = carryOverLine(line, earlier);
    if (carriedLine !== line) carried = true;
    return carriedLine;
  });
  return carried ? { ...synced, lines } : synced;
}

function carryOverLine(line: LyricsResultLine, earlier: LyricsResultLine): LyricsResultLine {
  const extras: Partial<LyricsResultLine> = {};
  if (earlier.romanized && !line.romanized) {
    extras.romanized = {
      segments: retimeSegments(earlier.romanized.segments, earlier, line),
      ...(earlier.romanized.background?.length
        ? { background: retimeSegments(earlier.romanized.background, earlier, line) }
        : {}),
    };
  }
  if (earlier.translation && !line.translation) extras.translation = earlier.translation;
  if (earlier.background?.length && !line.background?.length) {
    extras.background = retimeSegments(earlier.background, earlier, line);
  }
  if (earlier.voice > 0 && line.voice === 0) extras.voice = earlier.voice;
  return Object.keys(extras).length > 0 ? { ...line, ...extras } : line;
}

function retimeSegments(
  segments: LyricSegment[],
  from: Pick<LyricsResultLine, "startMs" | "endMs">,
  to: Pick<LyricsResultLine, "startMs" | "endMs">,
): LyricSegment[] {
  const length = from.endMs - from.startMs;
  const scale = length > 0 ? (to.endMs - to.startMs) / length : 1;
  const at = (ms: number) => Math.max(0, Math.round(to.startMs + (ms - from.startMs) * scale));
  return segments.map((segment) => ({
    ...segment,
    startMs: at(segment.startMs),
    endMs: at(segment.endMs),
  }));
}

function nearestLine(startMs: number, lines: LyricsResultLine[]) {
  let nearest = -1;
  let nearestDistance = CARRY_OVER_TOLERANCE_MS + 1;
  lines.forEach((line, index) => {
    const distance = Math.abs(line.startMs - startMs);
    if (distance < nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  });
  return nearest;
}

function joinSegments(segments: LyricSegment[]) {
  return segments
    .map((segment) => segment.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function foldLineText(value: string) {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

export function isLatinOnlyLine(value: string) {
  const letters = Array.from(value).filter((character) => /\p{L}/u.test(character));
  return (
    letters.length > 0 &&
    letters.every((character) => /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/u.test(character))
  );
}

const REDUNDANT_TRANSLATION_SIMILARITY = 0.6;

const REDUNDANT_TRANSLATION_MIN_FOLDED_LENGTH = 4;

function linesAreSimilar(left: string, right: string, minimum: number) {
  const a = Array.from(left);
  const b = Array.from(right);
  if (a.length === 0 || b.length === 0) return a.length === b.length;
  const longest = Math.max(a.length, b.length);
  const limit = Math.floor((1 - minimum) * longest + 1e-9);
  if (excessCharacters(a, b) > limit) return false;
  return editDistance(a, b, limit) <= limit;
}

function excessCharacters(left: string[], right: string[]) {
  const counts = new Map<string, number>();
  for (const character of left) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  let excessRight = 0;
  for (const character of right) {
    const count = counts.get(character) ?? 0;
    if (count === 0) {
      excessRight += 1;
    } else {
      counts.set(character, count - 1);
    }
  }
  let excessLeft = 0;
  for (const count of counts.values()) excessLeft += count;
  return Math.max(excessLeft, excessRight);
}

function editDistance(left: string[], right: string[], limit: number) {
  const [rows, columns] = left.length <= right.length ? [right, left] : [left, right];
  let previous = new Uint32Array(columns.length + 1);
  let current = new Uint32Array(columns.length + 1);
  for (let index = 0; index <= columns.length; index += 1) previous[index] = index;
  for (let row = 1; row <= rows.length; row += 1) {
    current[0] = row;
    let rowMinimum = row;
    for (let column = 1; column <= columns.length; column += 1) {
      const value = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (rows[row - 1] === columns[column - 1] ? 0 : 1),
      );
      current[column] = value;
      if (value < rowMinimum) rowMinimum = value;
    }
    if (rowMinimum > limit) return limit + 1;
    [previous, current] = [current, previous];
  }
  return previous[columns.length];
}

export function isRedundantTranslation(
  displayedText: string,
  translation: string,
  originalText: string = displayedText,
) {
  const foldedDisplayed = foldLineText(displayedText);
  const foldedTranslation = foldLineText(translation);
  if (foldedDisplayed === foldedTranslation) return true;
  const foldedOriginal =
    originalText === displayedText ? foldedDisplayed : foldLineText(originalText);
  if (
    foldedOriginal.length < REDUNDANT_TRANSLATION_MIN_FOLDED_LENGTH ||
    foldedTranslation.length < REDUNDANT_TRANSLATION_MIN_FOLDED_LENGTH
  ) {
    return false;
  }
  return (
    isLatinOnlyLine(originalText) &&
    isLatinOnlyLine(translation) &&
    linesAreSimilar(foldedOriginal, foldedTranslation, REDUNDANT_TRANSLATION_SIMILARITY)
  );
}

export function retimeRomanization(
  original: LyricSegment[],
  romanized: LyricSegment[],
): LyricSegment[] {
  const words = joinSegments(romanized).match(/\S+/g) ?? [];
  const weights = original.map((segment) => Array.from(segment.text.replace(/\s+/g, "")).length);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (words.length === 0 || total === 0) return romanized;

  const timeAt = (share: number, isEnd: boolean) => {
    let passed = 0;
    const target = share * total;
    for (let index = 0; index < original.length; index += 1) {
      if (weights[index] === 0) continue;
      const reached = isEnd ? target <= passed + weights[index] : target < passed + weights[index];
      if (reached || index === original.length - 1) {
        const { startMs, endMs } = original[index];
        const within = Math.min(1, Math.max(0, (target - passed) / weights[index]));
        return Math.round(startMs + within * (endMs - startMs));
      }
      passed += weights[index];
    }
    return original[original.length - 1].endMs;
  };

  const letters = words.reduce((sum, word) => sum + Array.from(word).length, 0);
  let before = 0;
  return words.map((word, index) => {
    const startMs = timeAt(before / letters, false);
    before += Array.from(word).length;
    return {
      startMs,
      endMs: timeAt(before / letters, true),
      text: index < words.length - 1 ? `${word} ` : word,
    };
  });
}

function buildLines(result: LyricsResult, script: LyricsScript): LyricLine[] {
  const lines = result.lines.map((line) => createLyricLine(line, result.wordTimed, script));
  const first = lines[0];
  if (first.timeMs > INTRODUCTION_THRESHOLD_MS) {
    lines.unshift({
      timeMs: 0,
      endTimeMs: first.timeMs,
      text: INSTRUMENTAL_BREAK_ICON,
      words: [],
      voice: 0,
    });
  }
  return lines;
}

function withReadings(
  original: LyricSegment[],
  romanized: LyricSegment[] | undefined,
  minWords: number,
): LyricSegment[] {
  if (!romanized || original.length < minWords || romanized.length !== original.length) {
    return original;
  }
  const paired = original.map((segment, index) => {
    const reading = romanized[index].text.trim();
    return foldLineText(reading) === foldLineText(segment.text) ? segment : { ...segment, reading };
  });
  return paired.some((segment) => segment.reading) ? paired : original;
}

function spacedRomanization(romanized: LyricSegment[], original: LyricSegment[]): LyricSegment[] {
  if (romanized.length < 2 || romanized.some((segment) => /\s$/.test(segment.text))) {
    return romanized;
  }
  if (foldLineText(joinSegments(romanized)) === foldLineText(joinSegments(original))) {
    return romanized;
  }
  return romanized.map((segment, index) =>
    index < romanized.length - 1 ? { ...segment, text: `${segment.text} ` } : segment,
  );
}

function createLyricLine(
  line: LyricsResultLine,
  wordTimed: boolean,
  script: LyricsScript,
): LyricLine {
  if (line.romanized) {
    line = {
      ...line,
      romanized: {
        ...line.romanized,
        segments: spacedRomanization(line.romanized.segments, line.segments),
      },
    };
  }
  const shown = script === "romanized" && line.romanized ? line.romanized : line;
  const segments =
    shown !== line && wordTimed && shown.segments.length < line.segments.length
      ? retimeRomanization(line.segments, shown.segments)
      : shown.segments;
  const text = joinSegments(segments);
  const pairing = script === "both" && wordTimed;
  const lyricLine: LyricLine = {
    timeMs: line.startMs,
    endTimeMs: Math.max(line.endMs, line.startMs + MIN_LINE_DURATION_MS),
    text: text || INSTRUMENTAL_BREAK_ICON,
    words: text.match(/\S+/g) ?? [],
    voice: line.voice,
  };
  if (wordTimed && segments.length > 0) {
    lyricLine.segments = pairing ? withReadings(segments, line.romanized?.segments, 2) : segments;
  }
  if (script === "both" && line.romanized && !lyricLine.segments?.some((s) => s.reading)) {
    const romanization = joinSegments(line.romanized.segments);
    if (foldLineText(romanization) !== foldLineText(text)) lyricLine.romanization = romanization;
  }
  const background = shown.background?.length ? shown.background : line.background;
  if (background?.length) {
    lyricLine.background = pairing
      ? withReadings(background, line.romanized?.background, 1)
      : background;
  }
  if (line.translation) {
    const originalText = joinSegments(line.segments);
    if (!isRedundantTranslation(text, line.translation, originalText)) {
      lyricLine.translation = line.translation;
    }
  }
  return lyricLine;
}

const VIDEO_KIND = new Set([
  "video",
  "videoclip",
  "vídeo",
  "audio",
  "lyric",
  "lyrics",
  "letra",
  "paroles",
  "testo",
  "visualizer",
  "visualiser",
  "mv",
  "m/v",
  "clip",
]);
const VIDEO_FILLER = new Set([
  "official",
  "oficial",
  "officiel",
  "ufficiale",
  "music",
  "full",
  "new",
  "with",
  "sub",
  "subtitulado",
  "subtitulada",
  "español",
  "traducción",
  "traduction",
  "translation",
  "de",
  "y",
  "et",
  "and",
  "&",
  "+",
  "/",
  "|",
  "hd",
  "hq",
  "4k",
  "8k",
  "uhd",
  "upgrade",
  "remaster",
  "remastered",
  "restored",
]);
const VIDEO_QUALITY = new Set(["hd", "hq", "4k", "8k", "uhd"]);

function isVideoDescriptor(label: string) {
  const words = label
    .toLowerCase()
    .replace(/m\/v/g, "mv")
    .split(/[\s,/]+/)
    .filter(Boolean);
  if (words.length === 0) return false;
  if (!words.every((word) => VIDEO_KIND.has(word) || VIDEO_FILLER.has(word))) return false;
  return words.some((word) => VIDEO_KIND.has(word) || VIDEO_QUALITY.has(word));
}

function isBareVideoSuffix(label: string) {
  return (
    (/^official\b/i.test(label) ||
      /^(?:hd|hq|4k|8k|uhd|mv|m\/v|lyrics?|(?:lyrics?|audio|music)\s+video|visuali[sz]er)$/i.test(
        label,
      )) &&
    isVideoDescriptor(label)
  );
}

function asciiBrackets(value: string) {
  return value
    .replace(/[\uFF08]/g, "(")
    .replace(/[\uFF09]/g, ")")
    .replace(/[\uFF3B\u3010]/g, "[")
    .replace(/[\uFF3D\u3011]/g, "]");
}

function normalizeLyricsTitle(title: string) {
  let normalized = asciiBrackets(title).trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const stripped = stripOneVideoLabel(normalized);
    if (stripped === normalized) return normalized;
    normalized = stripped;
  }
  return normalized;
}

function stripOneVideoLabel(title: string) {
  const leading = title.match(/^[([]([^)\]]*)[)\]]\s*(.+)$/);
  if (leading && isVideoDescriptor(leading[1])) return leading[2].trim();

  const beforeFeature = title.match(/^(.+?)\s*[([]([^)\]]*)[)\]]\s+((?:ft|feat|featuring)\b.*)$/i);
  if (beforeFeature && isVideoDescriptor(beforeFeature[2])) {
    return `${beforeFeature[1].trim()} ${beforeFeature[3].trim()}`;
  }

  const start = Math.max(title.lastIndexOf("("), title.lastIndexOf("["));
  if (start > 0) {
    const closing = title[start] === "(" ? ")" : "]";
    if (title.endsWith(closing) && isVideoDescriptor(title.slice(start + 1, -1))) {
      return title.slice(0, start).trimEnd();
    }
  }

  const separated = title.match(/^(.+?)\s+[|\-\u2013\u2014]\s+([^|\-\u2013\u2014]+)$/);
  if (
    separated &&
    (isBareVideoSuffix(separated[2]) || (/\s\|\s/.test(title) && isVideoDescriptor(separated[2])))
  ) {
    return separated[1].trim();
  }

  const words = title.split(/\s+/);
  for (let count = Math.min(5, words.length - 1); count >= 1; count -= 1) {
    if (isBareVideoSuffix(words.slice(-count).join(" "))) {
      return words.slice(0, -count).join(" ");
    }
  }
  return title;
}

function withoutChannelSuffix(title: string, artist: string) {
  const tail = title.match(/^(.+?)\s+\|\s+([^|]+)$/);
  return tail && isSameChannel(tail[2], artist) ? tail[1].trim() : title;
}

function unquote(title: string) {
  const quoted = title.match(/^["\u201C\u2018'](.+)["\u201D\u2019']$/);
  return quoted && !/["\u201C\u201D]/.test(quoted[1]) ? quoted[1].trim() : title;
}

function normalizeLyricsArtist(artist: string) {
  const synthetic = /(?:[-\u2013\u2014]\s*topic|vevo)\s*$/i.test(artist);
  const normalized = artist
    .replace(/\s*(?:[-\u2013\u2014]\s*topic|vevo)\s*$/i, "")
    .replace(/\s+(?:[-\u2013\u2014]\s*)?official(?:\s+(?:artist\s+)?channel)?\s*$/i, "")
    .trim();
  if (!synthetic) return normalized;
  return normalized
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
}

function isSameChannel(titleArtist: string, channelArtist: string) {
  const left = normalizeArtistComparison(titleArtist);
  const right = normalizeArtistComparison(channelArtist);
  if (left === right) return true;
  const [short, long] =
    left.length < right.length ? [titleArtist, channelArtist] : [channelArtist, titleArtist];
  const words = (value: string) =>
    ` ${normalizeTrackField(value)
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()} `;
  return Math.min(left.length, right.length) >= 3 && words(long).includes(words(short));
}

function normalizeArtistComparison(artist: string) {
  return normalizeTrackField(artist).replace(/[^\p{L}\p{N}]/gu, "");
}

function normalizeTrackField(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function validDuration(value: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
