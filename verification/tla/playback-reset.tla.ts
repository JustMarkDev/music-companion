import { PlaybackClock } from "../../src/playback-clock.ts";

type Status = "Playing" | "Paused" | "No session";
type Sample = {
  hasSession: boolean;
  isPlaying: boolean;
  status: Status;
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
};

type Pos = 0 | 1400;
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
let lastSameSong = true;

const at = () => (phase === 0 ? 0 : 12000);

export const tick = () => {
  if (phase < 1) phase = 1;
};

export const applyOtherSong = (playing: boolean, pos: Pos) => {
  const media: Sample = {
    hasSession: true,
    isPlaying: playing,
    status: playing ? "Playing" : "Paused",
    positionMs: pos,
    durationMs: 1000,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, false, at(), true);
  prev = media;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
  lastSameSong = false;
};

export const applyNoSession = () => {
  const media: Sample = {
    hasSession: false,
    isPlaying: false,
    status: "No session",
    positionMs: 0,
    durationMs: null,
    playbackRate: 1,
  };
  const update = clock.apply(prev, media, false, at(), true);
  prev = media;
  selected = update.selectedPositionMs;
  live = update.livePositionMs;
  usedLive = update.usedLivePosition;
  lastSameSong = false;
};

export const selectedIsReportedOrZero = () =>
  prev.hasSession ? selected === prev.positionMs : selected === 0 && live === null;

export const newSongOrClearedSessionNeverUsesLivePosition = () => lastSameSong || !usedLive;

export const newSongOrClearedSessionClearsPausedAnchor = () =>
  lastSameSong || clock.pausedPosition() === null;

export const reportedPositionAboveDurationIsKept = () =>
  prev.positionMs <= 1000 || selected === prev.positionMs;

export const syncedNeverFallsBelowSelected = () =>
  clock.syncedPosition(prev, 12000) >= selected && clock.syncedPosition(prev, 12000) >= 0;
