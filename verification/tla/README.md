# Formal verification models

These models use [tla-ts](https://tla-ts.com) (`tla@0.0.22`, applied through
`patches/tla@0.0.22.patch` in `patchedDependencies`) to model-check the pure
TypeScript logic behind playback timing, lyric line selection, metadata
parsing, retry budgeting and cache entries.

## Command

```shell
bun run formal
```

`formal` runs `tla "verification/tla/*.tla.ts" -noTE`. CI runs the same command
in the `frontend-checks` job; `verification/` and `patches/` are included in the
`detect-changed-areas` frontend path filter.

`-noTE` keeps failing runs from writing trace exploration specs. Exit code 0
means every invariant held in every reachable state of every model.

## Models and bounds

All models use relative `.ts` imports of the real production modules and keep
their parameter types as finite literal unions. State counts below are from the
post-fix `bun run formal` run (about 20 s wall clock locally).

| Model                                 | Production code under test                                                                                                                               | Bounded domain                                                                                                                                                                                                                         | Main invariants                                                                                                                                                                                                                                                                                                                                                     | Distinct states |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------: |
| `active-line.tla.ts`                  | `resolveActiveLineIndex` from `src/lyrics.ts`                                                                                                            | Lines at 0, 1000, 1400, 5000 ms; positions around line starts and the 200 ms jitter margin (`-100`, `0`, `200`, `999`, `1000`, `1199`, `1250`, `1399`, `1400`, `4900`, `5000`, `5200` in the cross-position check); playing true/false | Result stays in `[-1, lines.length - 1]`; covers the raw index and at most one held line; paused always equals raw; held line is only the next line within 200 ms of its start; active line never leads the position by more than 200 ms; increasing positions never move the highlight back while playing                                                          |              36 |
| `lyrics-metadata.tla.ts`              | `normalizeLyricsMetadata`, `normalizeDisplayMetadata` from `src/lyrics.ts`                                                                               | 3 artists (`Artist`, `ArtistVEVO`, `Uploader`) × 6 titles covering plain, `Artist - Song`, bracketed/labelled, `[MV]`, and `\| Artist` suffix forms                                                                                    | Normalization is idempotent; display metadata equals lyrics metadata; normalized fields are trimmed and non-empty                                                                                                                                                                                                                                                   |              17 |
| `playback-variant.tla.ts`             | `isSameCachedVariant`, `isSameSong`, `startsNewPlaybackVariant`, `variantToken` from `src/lyrics.ts`                                                     | 2 metadata keys × 4 durations (`null`, 180000, 183000, 183001 ms) for each side of a pair                                                                                                                                              | Cached matching is reflexive and symmetric; a cached match implies same song; for known durations `startsNewPlaybackVariant` is the negation of `isSameCachedVariant`; new-variant decisions follow the unknown/3 s tolerance rules; identical variants never start a new variant; token format                                                                     |              64 |
| `playback-clock.tla.ts`               | `PlaybackClock.apply`, `PlaybackClock.syncedPosition` from `src/playback-clock.ts`                                                                       | Same-song playing samples at poll phases 0, 1000, 12000 ms; positions `0`, `1000`, `1300`, `2000`, `12000`; event/fallback `allowPlayingDiscontinuity` true/false; stale duration 1000 ms                                              | Synced position is non-negative and non-decreasing in time; selected position is non-negative and is either the reported position or the live estimate; holding live implies `live !== null`; reported positions beyond the stale duration are kept, not clamped or wrapped; live is held only for lagging (`250 < behind <= 3000`) or fallback jumps over 10000 ms |             481 |
| `playback-pause.tla.ts`               | `PlaybackClock.apply`, `syncedPosition`, `pausedPosition` from `src/playback-clock.ts`                                                                   | Same-song playing/paused samples at 0 and 1000 ms; positions `0`, `700`, `1400`, `2000`; statuses `Paused` and `Paused session unavailable`                                                                                            | Synced position monotonic/non-negative; selected is live or reported; paused anchor exists exactly for paused states and equals the selection; paused reconciliation uses live within 750 ms or when the session is unavailable; playing hold rule; reported positions above the stale duration are kept                                                            |             225 |
| `playback-reset.tla.ts`               | `PlaybackClock.apply`, `syncedPosition`, `pausedPosition` from `src/playback-clock.ts`                                                                   | New-song samples (playing or paused, positions `0`/`1400`) and no-session samples at 0/12000 ms, stale duration 1000 ms                                                                                                                | New-song/no-session selections are the reported position (or 0 with `live = null` when there is no session); live is never used; paused anchor is cleared; positions beyond duration are kept; synced position never falls below the selection                                                                                                                      |              17 |
| `playback-pause-discontinuity.tla.ts` | `PlaybackClock.apply` from `src/playback-clock.ts`                                                                                                       | Phase-sequenced: first fallback playing sample at 1000 ms, pause at 2000 ms, resume fallback poll at 12000 ms; positions `0`, `23000`, `34000`                                                                                         | Paused position becomes the anchor; the first post-pause fallback jump over 10000 ms must be held as live, not accepted immediately                                                                                                                                                                                                                                 |              16 |
| `resume-confirmation.tla.ts`          | `PlaybackClock.shouldDeferResume` from `src/playback-clock.ts`                                                                                           | Previous statuses `Paused session unavailable`, `Paused`, `Playing`; positions `0`, `50`, `100`, `150`, `250`, `1000`; same-song and playing booleans                                                                                  | Deferral matches the confirmation rule (resume from unavailable + playing + same song; progress of at least 100 ms over the pending position confirms and clears it); non-applicable calls clear pending; a deferred sample becomes the new pending position                                                                                                        |             102 |
| `retry-budget.tla.ts`                 | `LyricsRetryBudget` (15000 ms base, 2 retries; plus a 0-retry budget) from `src/lyrics-loader.ts`                                                        | Retry, zero-budget retry and reset actions                                                                                                                                                                                             | Retries stay in `[0, 2]`; delay is `15000 * retries` and at most 30000 ms; exhaustion only after 2 retries; the zero-retry budget never returns a delay                                                                                                                                                                                                             |               4 |
| `lyrics-cache.tla.ts`                 | `isSameCachedVariant` and `PlaybackVariant` from `src/lyrics.ts` plus a synchronous mirror of `LyricsCache` entry bookkeeping from `src/lyrics-cache.ts` | Capacity bounded to 2 (production `MAX_PERSISTED_LYRICS` is 10000); 2 metadata keys × 4 durations; result `hit`/`miss`; word-sync-attempted boolean                                                                                    | Entries never exceed capacity; no two stored entries match the same variant under `isSameCachedVariant`; entry variants/results/flags stay in the modeled domain. Actions mirror put (replace matching variants, append, trim oldest), forget, mark-word-sync-attempted and clear                                                                                   |             801 |

The metadata, active-line, variant, retry and clock models call production
functions directly. `lyrics-cache.tla.ts` reuses the production matching
predicate, but its cache actions are a synchronous abstraction of the
`LyricsCache` class: tla-ts cannot call the class's `async` methods, and the
10000-entry persistence cap is too large for exhaustive search. Stale write
generations, IndexedDB reads/writes, loading from a persisted index and the
64-entry in-memory `loadedResults` LRU are therefore not modeled; the bounded
model covers the in-memory index invariants under capacity 2.

## Bugs found and fixed

### 1. Video labels left in normalized metadata

`lyrics-metadata.tla.ts` found a violation of
`normalizedMetadataIsIdempotent` and `displayMetadataMatchesLyricsMetadata`:

- Input: `{ artist: "Artist", title: "Song (Official Video) | Artist" }`.
- Before the fix: `normalizeLyricsMetadata` returned
  `{ artist: "Artist", title: "Song (Official Video)" }`; normalizing that
  result again returned `{ artist: "Artist", title: "Song" }`, while
  `normalizeDisplayMetadata` returned `"Song"` immediately.
- Same class: `Artist - Song (Official Video) | Artist` and
  `Artist「Song (Official Video)」`.
- Cause: `normalizeLyricsTitle` ran before the trailing channel suffix,
  quoted-title wrapper or surrounding quotes were removed, so video labels
  exposed by those removals were not stripped.
- Fix: `src/lyrics.ts` now normalizes the title after removing the channel
  suffix, re-runs `normalizeLyricsTitle` after quoted/combined extraction and
  unquoting, and returns the cleaned fallback title.
- Regression test: `src/lyrics.test.ts`, "strips video labels exposed after
  removing a channel suffix or quoted title". The invariants remain in the
  model and pass.

### 2. A rejected discontinuity survived a pause and confirmed a post-pause jump

`playback-pause-discontinuity.tla.ts` found a violation of
`firstPostPauseJumpIsHeld`:

- Counterexample before the fix: fallback sample 23000 ms at t=1000 ms was
  held (pending discontinuity `{ positionMs: 23000, sampledAtMs: 1000 }`);
  pausing at t=2000 ms with reported position 0 set the paused anchor to 0;
  the first fallback sample after pause at t=12000 ms reporting 34000 ms was
  immediately accepted (`usedLivePosition = false`, `selectedPositionMs = 34000`)
  because the stale pre-pause pending sample expected `23000 + 11000 = 34000`.
  A first post-pause jump over the 10 s fallback tolerance must instead be held
  (`usedLivePosition = true`, selection remains 0) until a second sample
  confirms it.
- Cause: `PlaybackClock.apply` cleared `pendingDiscontinuity` for no-session
  and playing/new-song samples, but not in the paused reconciliation branch.
- Fix: `src/playback-clock.ts` clears `pendingDiscontinuity` when applying a
  paused same-song sample.
- Regression test: `src/playback-clock.test.ts`, "does not confirm a
  post-pause jump from a discontinuity seen before the pause". The model
  invariant remains and passes (16 distinct states, 22 generated).

## Result

All ten models pass after the fixes: 1763 distinct states in total, 0 errors.
Pre-fix, `lyrics-metadata.tla.ts` and
`playback-pause-discontinuity.tla.ts` failed on the invariant violations
described above.

## Limits

- These are bounded checks: literal unions cover the listed positions, times,
  durations, artists and titles; `number` parameters use tla-ts's `-3..3` range
  where not narrowed by a literal union. Behavior outside those values is not
  proven.
- `resolveActiveLineIndex` assumes lines sorted by start time, matching the
  backend's `sort_by_key(start_ms)` and `buildLines` output.
- The metadata model checks a representative finite set of title/artist forms
  containing regexes; it is not an exhaustive proof over all strings.
- Clock models advance through a small set of monotonic poll timestamps and
  permit multiple samples at the same timestamp; wall-clock time never moves
  backwards in the models.
- A passing run proves only the listed invariants in every state the model
  reaches; asynchronous cache/store interleavings and UI callers are outside
  these models.
