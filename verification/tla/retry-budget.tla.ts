import { LyricsRetryBudget } from "../../src/lyrics-loader.ts";

const budget = new LyricsRetryBudget(15000, 2);
const zeroBudget = new LyricsRetryBudget(15000, 0);

let retries = 0;
let lastDelay = 0;
let exhausted = false;
let zeroRetries = 0;

export const retry = () => {
  const delay = budget.next();
  if (delay === null) {
    exhausted = true;
    return;
  }
  retries += 1;
  lastDelay = delay;
  exhausted = false;
};

export const zeroRetry = () => {
  const delay = zeroBudget.next();
  if (delay !== null) zeroRetries += 1;
};

export const reset = () => {
  budget.reset();
  zeroBudget.reset();
  retries = 0;
  lastDelay = 0;
  exhausted = false;
  zeroRetries = 0;
};

export const retriesStayWithinBudget = () => retries >= 0 && retries <= 2;

export const delayGrowsWithEachRetry = () =>
  retries === 0
    ? lastDelay === 0 && !exhausted
    : lastDelay === 15000 * retries && lastDelay <= 30000;

export const exhaustionMatchesBudget = () => !exhausted || retries === 2;

export const zeroBudgetNeverRetries = () => zeroRetries === 0;
