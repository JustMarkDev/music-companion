import { isSameCachedVariant, type PlaybackVariant } from "../../src/lyrics.ts";

type Key = "a::s" | "a::t";
type Dur = null | 180000 | 183000 | 183001;
type Result = "hit" | "miss";

type Entry = {
  variant: PlaybackVariant;
  result: Result;
  attempted: boolean;
};

const CAP = 2;

let entries: Entry[] = [];

const variantOf = (metadataKey: Key, durationMs: Dur): PlaybackVariant => ({
  metadataKey,
  durationMs,
});

export const put = (metadataKey: Key, durationMs: Dur, result: Result, attempted: boolean) => {
  const variant = variantOf(metadataKey, durationMs);
  const kept = entries.filter((entry) => !isSameCachedVariant(entry.variant, variant));
  const next = [...kept, { variant, result, attempted }];
  entries = next.slice(Math.max(0, next.length - CAP));
};

export const forget = (metadataKey: Key, durationMs: Dur) => {
  const variant = variantOf(metadataKey, durationMs);
  entries = entries.filter((entry) => !isSameCachedVariant(entry.variant, variant));
};

export const markWordSyncAttempted = (metadataKey: Key, durationMs: Dur) => {
  const variant = variantOf(metadataKey, durationMs);
  entries = entries.map((entry) =>
    !entry.attempted && isSameCachedVariant(entry.variant, variant)
      ? { variant: entry.variant, result: entry.result, attempted: true }
      : entry,
  );
};

export const clear = () => {
  entries = [];
};

export const entriesStayWithinCapacity = () => entries.length <= CAP;

export const matchingVariantsAreUnique = () => {
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      if (isSameCachedVariant(entries[left].variant, entries[right].variant)) return false;
    }
  }
  return true;
};

export const entriesCarryConsistentVariants = () => {
  for (const entry of entries) {
    if (entry.variant.metadataKey !== "a::s" && entry.variant.metadataKey !== "a::t") return false;
    if (entry.result !== "hit" && entry.result !== "miss") return false;
    if (entry.attempted !== true && entry.attempted !== false) return false;
  }
  return true;
};
