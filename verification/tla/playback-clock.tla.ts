import { PlaybackClock } from "../../src/playback-clock.ts";

type Sample = {
  hasSession: boolean;
  isPlaying: boolean;
  status: "Playing";
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
};

type Pos = 0 | 1000 | 1300 | 2000 | 12000;
type Phase = 0 | 1 | 2;

const initial: Sample = {
  hasSession: true,
  isPlaying: true,
  status: "Playing",
  positionMs: 0,
  durationMs: 1000,
  playbackRate: 1,
};

let clock = new PlaybackClock(0, 0);
let prev: Sample = initial;
let phase: Phase = 0;
let selected = 0;
let live: number | null = null;
let usedLive = false;
let lastAllow = true;

const at = () => (phase === 0 ? 0 : phase === 1 ? 1000 : 12000);

export const tick = () => {
  if (phase < 2) phase = (phase + 1) as Phase;
};

export const applyPlaying = (pos: Pos, allow: boolean) => {
  const media: Sample = {
    hasSession: true,
    isPlaying: true,
    status: "Playing",
    positionMs: pos,
    durationMs: 1000,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, at(), allow);
  prev = media;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
  lastAllow = allow;
};

const syncedAt = (time: 0 | 1000 | 12000) => clock.syncedPosition(prev, time);

export const syncedIsMonotonicAndNonNegative = () =>
  syncedAt(0) >= 0 && syncedAt(1000) >= syncedAt(0) && syncedAt(12000) >= syncedAt(1000);

export const selectedIsNeverNegative = () => selected >= 0;

export const selectedIsLiveOrReported = () =>
  selected === (usedLive && live !== null ? live : prev.positionMs);

export const usedLiveHasLiveValue = () => !usedLive || (live !== null && selected === live);

export const reportedPositionAboveDurationIsKept = () =>
  prev.positionMs <= 1000 ||
  usedLive ||
  (selected === prev.positionMs && syncedAt(12000) >= prev.positionMs);

export const heldLiveOnlyForDiscontinuity = () => {
  if (!usedLive || live === null) return true;
  const behind = live - prev.positionMs;
  if (behind > 250 && behind <= 3000) return true;
  return !lastAllow && Math.abs(prev.positionMs - live) > 10000;
};

export const syncedNeverFallsBelowSelected = () => syncedAt(12000) >= selected;
