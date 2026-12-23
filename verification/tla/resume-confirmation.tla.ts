import { PlaybackClock } from "../../src/playback-clock.ts";

type Status = "Paused session unavailable" | "Paused" | "Playing";
type Pos = 0 | 50 | 100 | 150 | 250 | 1000;

type Sample = {
  hasSession: boolean;
  isPlaying: boolean;
  status: Status;
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
};

const sample = (status: Status, playing: boolean, pos: Pos): Sample => ({
  hasSession: true,
  isPlaying: playing,
  status,
  positionMs: pos,
  durationMs: null,
  playbackRate: 1,
});

let clock = new PlaybackClock(0, 0);
let prevStatus: Status = "Paused session unavailable";
let pending: Pos | null = null;
let deferred = false;
let expectedDeferred = false;
let lastApplicable = false;
let lastPlaying = true;
let lastSameSong = true;
let lastPos: Pos = 0;

export const setPreviousStatus = (status: Status) => {
  prevStatus = status;
};

export const resume = (sameSong: boolean, playing: boolean, pos: Pos) => {
  const actual = clock.shouldDeferResume(
    sample(prevStatus, prevStatus === "Playing", 0),
    sample("Playing", playing, pos),
    sameSong,
  );
  const applicable = prevStatus === "Paused session unavailable" && playing && sameSong;
  let expected = false;
  if (applicable) {
    expected = pending === null || pos < pending + 100;
  }
  deferred = actual;
  expectedDeferred = expected;
  pending = applicable && expected ? pos : null;
  lastApplicable = applicable;
  lastPlaying = playing;
  lastSameSong = sameSong;
  lastPos = pos;
};

export const deferralMatchesConfirmationRule = () => deferred === expectedDeferred;

export const deferredOnlyWhileResumingFromUnavailable = () =>
  !deferred || (lastApplicable && lastPlaying && lastSameSong);

export const deferredPositionBecomesPending = () => !deferred || pending === lastPos;

export const pendingOnlyDuringDeferral = () => pending === null || deferred;

export const confirmationClearsPending = () => !lastApplicable || deferred || pending === null;
