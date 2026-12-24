# Formal verification

These models use [tla-ts](https://tla-ts.com) to check the playback and lyrics logic in `src/`. The pinned version is patched in `patches/`.

```shell
bun run formal
```

| Model                                 | Checks                                                     |
| ------------------------------------- | ---------------------------------------------------------- |
| `active-line.tla.ts`                  | The highlighted line never jumps ahead or back             |
| `lyrics-metadata.tla.ts`              | Cleaning a title twice gives the same result               |
| `playback-variant.tla.ts`             | Versions of a song are matched by title and duration       |
| `playback-clock.tla.ts`               | The position never goes backwards while playing            |
| `playback-pause.tla.ts`               | Pausing keeps the right position                           |
| `playback-reset.tla.ts`               | A new song or no session starts from the reported position |
| `playback-pause-discontinuity.tla.ts` | A jump after a pause needs a second reading to confirm it  |
| `resume-confirmation.tla.ts`          | Resuming after a lost session waits for real progress      |
| `retry-budget.tla.ts`                 | Retries and delays stay within their limits                |
| `lyrics-cache.tla.ts`                 | The cache stays within capacity and has no duplicates      |

Each model covers a small, fixed set of inputs. `lyrics-cache.tla.ts` checks a simplified copy of the cache, because tla-ts can't run its `async` methods; the other models call the production code.
