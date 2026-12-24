import { carryOverTracks, type LyricsResult, type PlaybackVariant } from "./lyrics";
import type { LyricsCache } from "./lyrics-cache";

export type LyricsLoaderDeps = {
  cache: Pick<LyricsCache, "get" | "requestGeneration" | "putIfCurrent" | "markWordSyncAttempted">;
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
};

export type LyricsQuery = {
  variant: PlaybackVariant;
  title: string;
  artist: string;
  durationMs: number | null;
};

export type LyricsLoad =
  | { status: "stale" }
  | { status: "cached"; result: LyricsResult | null }
  | { status: "fetched"; result: LyricsResult | null }
  | { status: "failed" };

export async function loadLyricsResult(
  deps: LyricsLoaderDeps,
  query: LyricsQuery,
  isCurrent: { track: () => boolean; request: () => number },
  onSearching: () => void,
): Promise<LyricsLoad> {
  const cached = await deps.cache.get(query.variant);
  if (!isCurrent.track()) return { status: "stale" };
  if (cached !== undefined) return { status: "cached", result: cached };

  onSearching();
  try {
    const cacheGeneration = deps.cache.requestGeneration();
    const requestId = isCurrent.request();
    const result = (await deps.invoke("fetch_lyrics", {
      title: query.title,
      artist: query.artist,
      durationMs: query.durationMs,
      requestId,
    })) as LyricsResult | null;
    if (requestId !== isCurrent.request() || !isCurrent.track()) return { status: "stale" };
    void deps.cache.putIfCurrent(cacheGeneration, query.variant, result);
    return { status: "fetched", result };
  } catch {
    return isCurrent.track() ? { status: "failed" } : { status: "stale" };
  }
}

export async function requestWordTiming(
  deps: LyricsLoaderDeps,
  query: LyricsQuery,
): Promise<LyricsResult | null> {
  const cacheGeneration = deps.cache.requestGeneration();
  const timed = (await deps.invoke("sync_lyrics_words", {
    title: query.title,
    artist: query.artist,
    durationMs: query.durationMs,
  })) as LyricsResult | null;
  const synced = timed && carryOverTracks(timed, await deps.cache.get(query.variant));
  if (!synced) {
    await deps.cache.markWordSyncAttempted(query.variant);
    return null;
  }
  await deps.cache.putIfCurrent(cacheGeneration, query.variant, synced, {
    wordSyncAttempted: true,
  });
  return synced;
}

export class LyricsRetryBudget {
  private used = 0;

  constructor(
    private readonly baseDelayMs: number,
    private readonly maxRetries: number,
  ) {}

  next() {
    if (this.used >= this.maxRetries) return null;
    this.used += 1;
    return this.baseDelayMs * this.used;
  }

  reset() {
    this.used = 0;
  }
}
