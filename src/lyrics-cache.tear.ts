import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { LyricsCache, MemoryLyricsStore } from "./lyrics-cache";
import type { LyricsResult, PlaybackVariant } from "./lyrics";

type Act =
  | { op: "put"; key: string; durationMs: number | null; name?: string }
  | { op: "get"; key: string; durationMs: number | null }
  | { op: "forget"; key: string; durationMs: number | null }
  | { op: "clear" };

type Reply =
  | { kind: "get"; result: LyricsResult | null | undefined }
  | { kind: "put"; ok: boolean }
  | { kind: "done" };

type Expected = { kind: "hit"; name: string } | { kind: "miss" } | { kind: "absent" };

type Observation = {
  vkey: string;
  result: string | null | undefined;
  wasTouched: boolean;
  expected: Expected | undefined;
};

type State = {
  serial: number;
  round: number;
  touched: string[];
  writes: Record<string, number>;
  cleared: boolean;
  observations: Observation[];
  ever: Record<string, string[]>;
  expected: Record<string, Expected>;
};

const variantOf = (action: Act): PlaybackVariant => ({
  metadataKey: `artist::${action.op === "clear" ? "a" : action.key}`,
  durationMs: action.op === "clear" ? null : action.durationMs,
});

const vkeyOf = (action: Act) =>
  action.op === "clear" ? "clear" : `${action.key}:${action.durationMs ?? "u"}`;

const lyrics = (name: string): LyricsResult => ({
  trackName: name,
  artistName: "Artist",
  albumName: "",
  duration: null,
  wordTimed: false,
  lines: [
    {
      startMs: 0,
      endMs: 2_000,
      voice: 0,
      segments: [{ startMs: 0, endMs: 2_000, text: name }],
    },
  ],
});

const cache = host<LyricsCache, Act, Reply>({
  open: () => new LyricsCache(new MemoryLyricsStore(), null, () => 0),
  act: async (app, action) => {
    if (action.op === "put") {
      const ok = await app.putIfCurrent(
        app.requestGeneration(),
        variantOf(action),
        action.name ? lyrics(action.name) : null,
      );
      return { kind: "put", ok };
    }
    if (action.op === "get") {
      return { kind: "get", result: await app.get(variantOf(action)) };
    }
    if (action.op === "forget") {
      await app.forget(variantOf(action));
      return { kind: "done" };
    }
    await app.clear();
    return { kind: "done" };
  },
});

export default test<Act, State, { cache: typeof cache }>({
  id: "lyrics-cache",
  maxSteps: 12,
  concurrency: 2,
  hosts: { cache },
  state: () => ({
    serial: 0,
    round: 0,
    touched: [],
    writes: {},
    cleared: false,
    observations: [],
    ever: {},
    expected: {},
  }),
  choices(w): Choice<Act>[] {
    const serial = w.state.serial;
    return [
      choice<Act>({ op: "put", key: "a", durationMs: 180_000, name: `r${serial}a1` }, 2),
      choice<Act>({ op: "put", key: "a", durationMs: 180_000, name: `r${serial}a2` }, 1),
      choice<Act>({ op: "put", key: "b", durationMs: 180_000, name: `r${serial}b1` }, 2),
      choice<Act>({ op: "put", key: "a", durationMs: null, name: `r${serial}u1` }, 1),
      choice<Act>({ op: "put", key: "a", durationMs: 180_000 }, 1),
      choice<Act>({ op: "get", key: "a", durationMs: 180_000 }, 3),
      choice<Act>({ op: "get", key: "b", durationMs: 180_000 }, 2),
      choice<Act>({ op: "get", key: "a", durationMs: null }, 2),
      choice<Act>({ op: "forget", key: "a", durationMs: 180_000 }, 1),
      choice<Act>({ op: "forget", key: "b", durationMs: 180_000 }, 1),
      choice<Act>({ op: "clear" }, 1),
    ];
  },
  act(w, action) {
    const state = w.state;
    if (state.round !== w.step) {
      state.round = w.step;
      state.touched = [];
      state.writes = {};
      state.cleared = false;
      state.observations = [];
    }
    if (action.op === "clear") {
      state.cleared = true;
    } else if (action.op === "put" || action.op === "forget") {
      const vkey = vkeyOf(action);
      state.touched.push(vkey);
      if (action.op === "put") {
        state.writes[vkey] = (state.writes[vkey] ?? 0) + 1;
        state.serial += 1;
      }
    }
    w.hosts.cache.send(action);
  },
  reply(w, sent, reply) {
    const state = w.state;
    const action = sent.action as Act;
    if (action.op === "get") {
      const vkey = vkeyOf(action);
      const answer = (reply as { kind: "get"; result: LyricsResult | null | undefined }).result;
      const result = answer === undefined ? undefined : answer === null ? null : answer.trackName;
      const wasTouched = state.cleared || state.touched.includes(vkey);
      state.observations.push({ vkey, result, wasTouched, expected: state.expected[vkey] });
      if (!wasTouched) {
        if (result === undefined) state.expected[vkey] = { kind: "absent" };
        else if (result === null) state.expected[vkey] = { kind: "miss" };
        else state.expected[vkey] = { kind: "hit", name: result };
      }
      return;
    }
    if (action.op === "put") {
      const vkey = vkeyOf(action);
      if (action.name) {
        const names = state.ever[vkey] ?? (state.ever[vkey] = []);
        if (!names.includes(action.name)) names.push(action.name);
      }
      if (!(reply as { kind: "put"; ok: boolean }).ok) return;
      if (state.cleared || (state.writes[vkey] ?? 0) > 1) {
        delete state.expected[vkey];
        return;
      }
      state.expected[vkey] = action.name ? { kind: "hit", name: action.name } : { kind: "miss" };
      return;
    }
    if (action.op === "forget") {
      const vkey = vkeyOf(action);
      if (state.cleared || (state.writes[vkey] ?? 0) > 0) delete state.expected[vkey];
      else state.expected[vkey] = { kind: "absent" };
      return;
    }
    state.expected = {};
  },
  check(w) {
    for (const observation of w.state.observations) {
      const { vkey, result, wasTouched, expected } = observation;
      if (result !== undefined && result !== null) {
        assert(
          w.state.ever[vkey]?.includes(result) === true,
          "no-cross-variant-result",
          `${vkey} returned ${result}, which was never put for it`,
        );
      }
      if (wasTouched || !expected) continue;
      if (expected.kind === "absent") {
        assert(
          result === undefined,
          "forgotten-entry-stays-gone",
          `${vkey} came back as ${String(result)}`,
        );
      } else if (expected.kind === "miss") {
        assert(result === null, "cached-miss-returns-null", `${vkey} returned ${String(result)}`);
      } else {
        assert(
          result === expected.name,
          "latest-put-is-returned",
          `${vkey} returned ${String(result)} instead of ${expected.name}`,
        );
      }
    }
  },
});
