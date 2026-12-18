import { PlaybackClock } from "../../src/playback-clock.ts";

type Sample = {
  hasSession: boolean;
  isPlaying: boolean;
  status: "Playing" | "Paused" | "Paused session unavailable";
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
};

type Pos = 0 | 700 | 1400 | 2000;
type Phase = 0 | 1;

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

const at = () => (phase === 0 ? 0 : 1000);

export const tick = () => {
  if (phase < 1) phase = 1;
};

export const applyPlaying = (pos: Pos) => {
  const media: Sample = {
    hasSession: true,
    isPlaying: true,
    status: "Playing",
    positionMs: pos,
    durationMs: 1000,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, at(), true);
  prev = media;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
};

export const applyPaused = (pos: Pos, status: "Paused" | "Paused session unavailable") => {
  const media: Sample = {
    hasSession: true,
    isPlaying: false,
    status,
    positionMs: pos,
    durationMs: 1000,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, at(), true);
  prev = media;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
};

const syncedAt = (time: 0 | 1000 | 2000) => clock.syncedPosition(prev, time);

export const syncedIsMonotonicAndNonNegative = () =>
  syncedAt(0) >= 0 && syncedAt(1000) >= syncedAt(0) && syncedAt(2000) >= syncedAt(1000);

export const selectedIsLiveOrReported = () =>
  selected === (usedLive && live !== null ? live : prev.positionMs);

export const usedLiveHasLiveValue = () => !usedLive || (live !== null && selected === live);

export const pausedAnchorMatchesState = () =>
  prev.isPlaying ? clock.pausedPosition() === null : clock.pausedPosition() === selected;

export const pausedReconciliationRule = () => {
  if (prev.isPlaying) return true;
  if (live === null) return !usedLive;
  if (prev.status === "Paused session unavailable") return usedLive;
  return usedLive === Math.abs(prev.positionMs - live) <= 750;
};

export const playingHoldRule = () => {
  if (!prev.isPlaying || !usedLive || live === null) return true;
  const behind = live - prev.positionMs;
  return behind > 250 && behind <= 3000;
};

export const reportedPositionAboveDurationIsKept = () =>
  prev.positionMs <= 1000 ||
  usedLive ||
  (selected === prev.positionMs && syncedAt(2000) >= prev.positionMs);
