import {
  isSameCachedVariant,
  isSameSong,
  startsNewPlaybackVariant,
  variantToken,
  type PlaybackVariant,
} from "../../src/lyrics.ts";

type Key = "a::s" | "a::t";
type Dur = null | 180000 | 183000 | 183001;

let left: PlaybackVariant = { metadataKey: "a::s", durationMs: 180000 };
let right: PlaybackVariant = { metadataKey: "a::s", durationMs: 180000 };

export const setLeft = (metadataKey: Key, durationMs: Dur) => {
  left = { metadataKey, durationMs };
};

export const setRight = (metadataKey: Key, durationMs: Dur) => {
  right = { metadataKey, durationMs };
};

export const cachedMatchIsSymmetric = () =>
  isSameCachedVariant(left, right) === isSameCachedVariant(right, left);

export const cachedMatchIsReflexive = () => isSameCachedVariant(left, left);

export const cachedMatchImpliesSameSong = () =>
  !isSameCachedVariant(left, right) || isSameSong(left, right);

export const sameSongIsSymmetric = () => isSameSong(left, right) === isSameSong(right, left);

export const knownDurationsAgreeOnNewVariant = () => {
  if (left.durationMs === null || right.durationMs === null) return true;
  return startsNewPlaybackVariant(left, right) === !isSameCachedVariant(left, right);
};

export const newVariantImpliesSongChange = () =>
  !startsNewPlaybackVariant(left, right) ||
  left.metadataKey !== right.metadataKey ||
  left.durationMs === null ||
  right.durationMs === null ||
  Math.abs(left.durationMs - right.durationMs) > 3000;

export const newVariantOnlyForKnownLargerDuration = () => {
  if (left.metadataKey !== right.metadataKey || right.durationMs === null) {
    return startsNewPlaybackVariant(left, right) === (left.metadataKey !== right.metadataKey);
  }
  if (left.durationMs === null) return startsNewPlaybackVariant(left, right);
  return (
    startsNewPlaybackVariant(left, right) === Math.abs(left.durationMs - right.durationMs) > 3000
  );
};

export const neverNewForIdenticalVariant = () =>
  !startsNewPlaybackVariant(left, left) && isSameCachedVariant(left, left);

export const tokenUsesMetadataKeyAndDuration = () =>
  variantToken(left) ===
  `${left.metadataKey}::${left.durationMs === null ? "unknown" : String(left.durationMs)}`;
