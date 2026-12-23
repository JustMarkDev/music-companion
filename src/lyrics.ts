import type { LyricsScript } from "./settings";

export const PLAYBACK_VARIANT_TOLERANCE_MS = 3_000;
const INTRODUCTION_THRESHOLD_MS = 3_000;
const MIN_LINE_DURATION_MS = 320;
const INSTRUMENTAL_BREAK_ICON = "♪";
/** How far a carried-over track may start from the line it is put on. */
const CARRY_OVER_TOLERANCE_MS = 3_000;

/** One timed piece of a line: a word, or a syllable when the source splits words. */
export type LyricSegment = {
  startMs: number;
  endMs: number;
  /** Includes the spacing that follows it, so segments concatenate to the line. */
  text: string;
  /** Its romanization, shown under it when the script is "both". */
  reading?: string;
};

/** A line written in one script: its lead vocal and any background vocals. */
export type LyricsLineText = {
  segments: LyricSegment[];
  background?: LyricSegment[];
};

/** A line as the backend sends it. */
export type LyricsResultLine = LyricsLineText & {
  startMs: number;
  endMs: number;
  /** 0 for the lead singer, 1 for the other singer of a duet. */
  voice: number;
  romanized?: LyricsLineText;
  translation?: string;
};

export type LyricsResult = {
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number | null;
  /** True when some line times its individual words. */
  wordTimed: boolean;
  /** The service the lyrics came from. */
  source?: string;
  lines: LyricsResultLine[];
};

export type LyricLine = {
  timeMs: number;
  endTimeMs: number;
  text: string;
  words: string[];
  voice: number;
  /** Present only when the source timed individual words. */
  segments?: LyricSegment[];
  background?: LyricSegment[];
  translation?: string;
  /** The whole romanized line, for "both" on a line whose words cannot carry their own. */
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

/** What the empty state shows when a lyrics lookup found nothing usable. */
export type LyricsEmptyState = {
  title: string;
};

/** Describes the empty state for a lyrics lookup that found nothing usable. */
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

  // 'YOASOBI「夜に駆ける」': the title in Japanese quotation marks follows the artist.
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
  // A video title names its artist first, but the channel is not always that
  // artist (a lyrics channel, a label), so without a video descriptor the title
  // is only split when it agrees with the channel.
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

/**
 * Display policy for scripts and translations.
 *
 * "original" and "romanized" show a single main line: the romanization when
 * lrc.red provides one for the line, otherwise the original. "both" keeps the
 * original and puts its romanization under it: under each word when lrc.red
 * pairs them (see `withReadings`), else as one line below. That takes the
 * second line, so the caller hides the translation then. lrc.red's translation,
 * when the user enables it, is a secondary line under the main one. A
 * translation that only echoes the line is dropped (see `isRedundantTranslation`).
 */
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

/**
 * How far below the current line playback must fall before the highlight moves
 * back while playing. Position samples jitter backwards by ~100 ms (a stale
 * fallback sample, a pause reconcile), which used to flip the highlight to the
 * previous line for a frame before moving on. A real seek or restart falls much
 * further, so only it moves the highlight back. The window stays below the gap
 * of even dense lyrics, so a position squarely inside the previous line still
 * moves back.
 */
export const ACTIVE_LINE_BACKWARD_MARGIN_MS = 200;

/**
 * Picks the lyric line for `positionMs`, holding `currentIndex` across small
 * backward jitter while playing. Moves forward freely and always moves back
 * when paused (scrubbing) or when playback falls well before the current line
 * (a real seek or restart).
 */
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
  // Only a single-line flicker inside the jitter window is held: a position
  // past several lines, or squarely inside an earlier one, is a real step
  // back even when it lands close to the current line.
  if (raw !== currentIndex - 1) return raw;
  if (positionMs < lines[currentIndex].timeMs - ACTIVE_LINE_BACKWARD_MARGIN_MS) return raw;
  return currentIndex;
}

/**
 * How far the position may fall behind what a word fill last showed before the
 * fill follows it back. Each poll re-anchors the clock to the player's reported
 * position, which lags the real one, so the clock steps back by a few hundred
 * ms and an already-sung word at the end of a line would un-fill and refill.
 * Only a real seek or restart falls further.
 */
export const WORD_PROGRESS_BACKWARD_MARGIN_MS = 500;

/** The position a word fill is drawn at: it holds across small backward steps while playing. */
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

/**
 * True when at least one line has a romanization that differs from the line.
 * lrc.red tags some Latin-script songs with a transliteration that only repeats
 * the lyrics; there is nothing to switch to for those.
 */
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

/** True when at least one line has a translation. */
export function hasTranslation(result: LyricsResult | null | undefined) {
  return Boolean(result?.lines.some((line) => line.translation));
}

/**
 * Gives freshly word-synced lyrics what the song had before and the sync does not
 * carry: its romanization, translation, background vocals and the singer of each
 * line. Each is carried on its own, so one the synced line already has does not
 * stop the others. Two lines are paired when each is the other's nearest in time,
 * within a few seconds, so nothing is put on a line it does not belong to; what is
 * carried is re-timed to the synced line.
 */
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

/** `line` with what `earlier`, the same line before a sync, had and it lacks. */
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

/** Maps times within the span of the line `from` onto the span of the line `to`. */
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

/** Index of the line that starts closest to `startMs`, or -1 when none is within tolerance. */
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

/**
 * The line as lrc.red breaks it: each segment carries its trailing space, so
 * adjacent syllable spans concatenate ("kowa" + "re" is "koware") while spaced
 * spans stay apart. Runs of whitespace collapse to one; the line is trimmed.
 */
function joinSegments(segments: LyricSegment[]) {
  return segments
    .map((segment) => segment.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Folds a line for echo comparison: single-spaced, trimmed, lowercased.
 */
function foldLineText(value: string) {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * True when every letter of the line is Latin, accents included (mirroring the
 * provider match in `src-tauri/src/lyrics.rs`); digits, punctuation and spacing
 * are ignored. Needs at least one letter, so "♪" or "…" are never Latin-only.
 */
export function isLatinOnlyLine(value: string) {
  const letters = Array.from(value).filter((character) => /\p{L}/u.test(character));
  return (
    letters.length > 0 &&
    letters.every((character) => /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/u.test(character))
  );
}

/** Below this edit similarity a Latin translation is a real translation, not an echo. */
const REDUNDANT_TRANSLATION_SIMILARITY = 0.6;

/**
 * Below this folded length the fuzzy echo check does not apply: on very short
 * lines a single edit is most of the string (e.g. "Non" vs "No"), so only an
 * exact fold match counts as redundant.
 */
const REDUNDANT_TRANSLATION_MIN_FOLDED_LENGTH = 4;

/**
 * True when the edit similarity of two folded lines reaches `minimum`. A lower
 * bound runs first: turning one text into the other needs at least as many edits
 * as one text has characters the other lacks, so a genuine translation sharing
 * few characters never pays for the quadratic comparison.
 */
function linesAreSimilar(left: string, right: string, minimum: number) {
  const a = Array.from(left);
  const b = Array.from(right);
  if (a.length === 0 || b.length === 0) return a.length === b.length;
  const longest = Math.max(a.length, b.length);
  // The epsilon keeps a mathematically integral limit from flooring one below
  // when `1 - minimum` rounds down in binary.
  const limit = Math.floor((1 - minimum) * longest + 1e-9);
  if (excessCharacters(a, b) > limit) return false;
  return editDistance(a, b, limit) <= limit;
}

/**
 * How many characters one text has that the other lacks, the larger of the two
 * counts: an edit clears at most one such character, so it is a lower bound on
 * the edit distance.
 */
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

/** Edit distance of two texts, or a value greater than `limit` once it is known to exceed it. */
function editDistance(left: string[], right: string[], limit: number) {
  // The typed arrays hold the shorter text, so they are as short as possible.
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
    // A row's values never fall below the previous row's smallest, so once the
    // whole row is past the limit the final distance cannot come back under it.
    if (rowMinimum > limit) return limit + 1;
    [previous, current] = [current, previous];
  }
  return previous[columns.length];
}

/**
 * True when showing `translation` under the line would only repeat it, so the
 * sub-line is dropped. A translation matching the displayed (possibly
 * romanized) line is always redundant. Otherwise the original decides: lrc.red
 * echoes Latin-script lines into its English translation track ("just u…" as
 * "Just you…") instead of translating them, so a Latin-only original with a
 * near-identical Latin translation is redundant too (for lines long enough
 * for the fuzzy check to mean something; very short lines only count when
 * they fold exactly). Genuine translations into
 * another language ("Des yeux…" into "Eyes that…") share little surface text
 * and are kept.
 */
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

/**
 * Gives each word of a romanization the time of the original words it sits
 * under. Romanized words do not pair with the original ones, so the line is
 * laid out by text length: a word starts where the share of the original text
 * that precedes it is played. Words are re-split on lrc.red's own breaks —
 * adjacent syllable spans concatenate while spaced spans stay apart — and
 * rejoined with single spaces, so the rebuilt line keeps the provider's
 * spacing between syllables and words.
 */
export function retimeRomanization(
  original: LyricSegment[],
  romanized: LyricSegment[],
): LyricSegment[] {
  const words = joinSegments(romanized).match(/\S+/g) ?? [];
  const weights = original.map((segment) => Array.from(segment.text.replace(/\s+/g, "")).length);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (words.length === 0 || total === 0) return romanized;

  // The time at which `share` (0-1) of the original text has been played. Where one
  // original word ends and the next begins, a word's start takes the next one's time
  // and its end the previous one's.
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

/**
 * `original` with the romanization of each word attached as its reading, or
 * unchanged when they cannot be paired. lrc.red romanizes a word-timed line span
 * by span, so the nth romanized span sits under the nth original one. A word
 * whose romanization repeats it ("LUV") gets none. A line with fewer than
 * `minWords` words is not paired: its whole romanization goes on a line below.
 */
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

/**
 * The romanized spans of a line with a space between each, when lrc.red gave none
 * ("daitoukyou" "kyou" "sou" would run into "daitoukyoukyousou"). Spans that
 * already have spacing are the provider's own word breaks and stay as they are,
 * and so does a romanization that only repeats the line: its spans are the
 * syllables of one Latin word.
 */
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
  // A line the romanization skips keeps its original text. Either way there is
  // one main line, never the original beside its romanization.
  const shown = script === "romanized" && line.romanized ? line.romanized : line;
  // A romanization timed as a whole, under words that are timed one by one, moves with them.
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
  // A transliteration of the lead vocal has no background vocals of its own.
  const background = shown.background?.length ? shown.background : line.background;
  if (background?.length) {
    lyricLine.background = pairing
      ? withReadings(background, line.romanized?.background, 1)
      : background;
  }
  // The translation stays an optional secondary line (rendered by the overlay
  // only when the setting is on); one that only echoes the line is dropped.
  if (line.translation) {
    const originalText = joinSegments(line.segments);
    if (!isRedundantTranslation(text, line.translation, originalText)) {
      lyricLine.translation = line.translation;
    }
  }
  return lyricLine;
}

/**
 * Words a video label is made of. A label is a descriptor ("Official Music
 * Video", "Lyrics + Traducción", "4K") when every word is one of these and at
 * least one is a `VIDEO_KIND`; a lone quality tag ("HD") is one too.
 */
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
  // "4K Remaster" is a video label, "2013 Remaster" an audio one.
  return words.some((word) => VIDEO_KIND.has(word) || VIDEO_QUALITY.has(word));
}

/** An unbracketed ending that is a video label for sure: titles may end in "Audio" too. */
function isBareVideoSuffix(label: string) {
  return (
    (/^official\b/i.test(label) ||
      /^(?:hd|hq|4k|8k|uhd|mv|m\/v|lyrics?|(?:lyrics?|audio|music)\s+video|visuali[sz]er)$/i.test(
        label,
      )) &&
    isVideoDescriptor(label)
  );
}

/** Brackets of other widths and kinds, as brackets this file handles. */
function asciiBrackets(value: string) {
  return value
    .replace(/[\uFF08]/g, "(")
    .replace(/[\uFF09]/g, ")")
    .replace(/[\uFF3B\u3010]/g, "[")
    .replace(/[\uFF3D\u3011]/g, "]");
}

/** The title without the video labels around it: "(Official Video)", "| Lyrics", "[4K]". */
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
  // A label in front: "[MV] Artist - Song".
  const leading = title.match(/^[([]([^)\]]*)[)\]]\s*(.+)$/);
  if (leading && isVideoDescriptor(leading[1])) return leading[2].trim();

  // A label before a featured artist: "Song (Official Video) ft. X".
  const beforeFeature = title.match(/^(.+?)\s*[([]([^)\]]*)[)\]]\s+((?:ft|feat|featuring)\b.*)$/i);
  if (beforeFeature && isVideoDescriptor(beforeFeature[2])) {
    return `${beforeFeature[1].trim()} ${beforeFeature[3].trim()}`;
  }

  // A bracketed label at the end.
  const start = Math.max(title.lastIndexOf("("), title.lastIndexOf("["));
  if (start > 0) {
    const closing = title[start] === "(" ? ")" : "]";
    if (title.endsWith(closing) && isVideoDescriptor(title.slice(start + 1, -1))) {
      return title.slice(0, start).trimEnd();
    }
  }

  // "| Official Video" or "- 4K": a label after a separator.
  const separated = title.match(/^(.+?)\s+[|\-\u2013\u2014]\s+([^|\-\u2013\u2014]+)$/);
  // After a dash a bare "Video" may be the song ("Artist - Video"), so it needs a sure label.
  if (
    separated &&
    (isBareVideoSuffix(separated[2]) || (/\s\|\s/.test(title) && isVideoDescriptor(separated[2])))
  ) {
    return separated[1].trim();
  }

  // A label that just follows the title: "Song Official Video".
  const words = title.split(/\s+/);
  for (let count = Math.min(5, words.length - 1); count >= 1; count -= 1) {
    if (isBareVideoSuffix(words.slice(-count).join(" "))) {
      return words.slice(0, -count).join(" ");
    }
  }
  return title;
}

/** "Song | Artist": the channel named after the title. */
function withoutChannelSuffix(title: string, artist: string) {
  const tail = title.match(/^(.+?)\s+\|\s+([^|]+)$/);
  return tail && isSameChannel(tail[2], artist) ? tail[1].trim() : title;
}

/** A title that was quoted: `"Blank Space"`. */
function unquote(title: string) {
  const quoted = title.match(/^["\u201C\u2018'](.+)["\u201D\u2019']$/);
  return quoted && !/["\u201C\u201D]/.test(quoted[1]) ? quoted[1].trim() : title;
}

function normalizeLyricsArtist(artist: string) {
  const synthetic = /(?:[-\u2013\u2014]\s*topic|vevo)\s*$/i.test(artist);
  const normalized = artist
    .replace(/\s*(?:[-\u2013\u2014]\s*topic|vevo)\s*$/i, "")
    // "Queen Official" and "Queen - Official Channel" are channels, not names.
    .replace(/\s+(?:[-\u2013\u2014]\s*)?official(?:\s+(?:artist\s+)?channel)?\s*$/i, "")
    .trim();
  if (!synthetic) return normalized;
  return normalized
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
}

/** True when a title's artist is the channel's: equal, or one names the other ("A & B" and "A"). */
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
