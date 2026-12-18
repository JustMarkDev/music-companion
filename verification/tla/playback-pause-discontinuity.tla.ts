import { PlaybackClock } from "../../src/playback-clock.ts";

type Sample = {
  hasSession: boolean;
  isPlaying: boolean;
  status: "Playing" | "Paused";
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
};

type Pos = 0 | 23000 | 34000;
type Phase = 0 | 1 | 2 | 3;

const initial: Sample = {
  hasSession: true,
  isPlaying: true,
  status: "Playing",
  positionMs: 0,
  durationMs: null,
  playbackRate: 1,
};

let clock = new PlaybackClock(0, 0);
let prev: Sample = initial;
let phase: Phase = 0;
let selected = 0;
let live: number | null = null;
let usedLive = false;

export const firstFallbackSample = (pos: Pos) => {
  if (phase !== 0) return;
  const media: Sample = {
    hasSession: true,
    isPlaying: true,
    status: "Playing",
    positionMs: pos,
    durationMs: null,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, 1000, false);
  prev = media;
  phase = 1;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
};

export const pause = (pos: Pos) => {
  if (phase !== 1) return;
  const media: Sample = {
    hasSession: true,
    isPlaying: false,
    status: "Paused",
    positionMs: pos,
    durationMs: null,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, 2000, false);
  prev = media;
  phase = 2;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
};

export const resumeFallbackPoll = (pos: Pos) => {
  if (phase !== 2) return;
  const media: Sample = {
    hasSession: true,
    isPlaying: true,
    status: "Playing",
    positionMs: pos,
    durationMs: null,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, true, 12000, false);
  prev = media;
  phase = 3;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
};

export const pausedPositionBecomesAnchor = () => phase !== 2 || clock.pausedPosition() === selected;

export const firstPostPauseJumpIsHeld = () => {
  if (phase !== 3 || live === null) return true;
  if (Math.abs(prev.positionMs - live) <= 10000) return true;
  return usedLive && selected === live;
};
