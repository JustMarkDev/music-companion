import { resolveActiveLineIndex } from "../../src/lyrics.ts";

type Pos =
  | -100
  | 0
  | 199
  | 200
  | 250
  | 999
  | 1000
  | 1199
  | 1200
  | 1250
  | 1399
  | 1400
  | 4900
  | 5000
  | 5200;

const lines = [{ timeMs: 0 }, { timeMs: 1000 }, { timeMs: 1400 }, { timeMs: 5000 }];
const positions: Pos[] = [-100, 0, 200, 999, 1000, 1199, 1250, 1399, 1400, 4900, 5000, 5200];

let active = -1;
let position = -100;
let playing = false;

const rawIndex = (pos: number) => {
  let raw = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].timeMs <= pos) raw = index;
  }
  return raw;
};

export const update = (pos: Pos, isPlaying: boolean) => {
  active = resolveActiveLineIndex(lines, pos, active, isPlaying);
  position = pos;
  playing = isPlaying;
};

export const reload = () => {
  active = -1;
  position = -100;
  playing = false;
};

export const activeStaysInBounds = () => active >= -1 && active < lines.length;

export const activeCoversRawWithinOneLine = () => {
  const raw = rawIndex(position);
  return active >= raw && active <= raw + 1;
};

export const pausedFollowsRawSelection = () => playing || active === rawIndex(position);

export const activeIsRawOrHeldNext = () => {
  const raw = rawIndex(position);
  if (active === raw) return true;
  if (!playing) return false;
  if (active !== raw + 1) return false;
  if (active < 0 || active >= lines.length) return false;
  return position >= lines[active].timeMs - 200;
};

export const activeNeverLeadsPositionByMoreThanMargin = () =>
  active < 0 || position >= lines[active].timeMs - 200;

export const forwardPositionsNeverMoveBackWhilePlaying = () => {
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      if (positions[i] <= positions[j]) {
        const first = resolveActiveLineIndex(lines, positions[i], active, true);
        const second = resolveActiveLineIndex(lines, positions[j], first, true);
        if (second < first) return false;
      }
    }
  }
  return true;
};
