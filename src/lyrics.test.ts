import { describe, expect, it } from "vite-plus/test";
import {
  carryOverTracks,
  getLocalLyricsNotice,
  hasRomanization,
  hasTranslation,
  isLatinOnlyLine,
  isRedundantTranslation,
  isSameCachedVariant,
  isSameSong,
  lyricsEmptyState,
  normalizeLyricsMetadata,
  playbackVariant,
  resolveActiveLineIndex,
  resolveWordPosition,
  retimeRomanization,
  selectLyricsDisplay,
  startsNewPlaybackVariant,
  SYNC_IDLE_MAX_MS,
  syncIdleDelay,
  type LyricsResult,
  type LyricsResultLine,
  type LyricSegment,
} from "./lyrics";

const segment = (startMs: number, endMs: number, text: string): LyricSegment => ({
  startMs,
  endMs,
  text,
});

/** A line of timed words, each lasting 500 ms from `startMs`. */
const line = (
  startMs: number,
  words: string[],
  extras: Partial<LyricsResultLine> = {},
): LyricsResultLine => ({
  startMs,
  endMs: startMs + words.length * 500,
  voice: 0,
  segments: words.map((word, index) =>
    segment(
      startMs + index * 500,
      startMs + (index + 1) * 500,
      index < words.length - 1 ? `${word} ` : word,
    ),
  ),
  ...extras,
});

const result = (overrides: Partial<LyricsResult> = {}): LyricsResult => ({
  trackName: "Song",
  artistName: "Artist",
  albumName: "Album",
  duration: 180,
  wordTimed: true,
  lines: [
    line(1_000, ["Original", "words"], {
      romanized: { segments: [segment(1_000, 2_000, "Romanized")] },
      translation: "Translated",
    }),
  ],
  ...overrides,
});

describe("playback variants", () => {
  const media = (durationMs: number | null) => ({
    hasSession: true,
    artist: "Artist",
    title: "Song",
    durationMs,
  });

  it("normalizes official video metadata and synthetic channel names", () => {
    expect(
      normalizeLyricsMetadata({
        artist: "ExampleArtistVEVO",
        title: "Example Artist - The Song (Official Music Video)",
      }),
    ).toEqual({ artist: "Example Artist", title: "The Song" });
  });

  it("reads the artist and song out of the titles YouTube videos have", () => {
    const cases: Array<[string, string, string, string]> = [
      [
        "Queen Official",
        "Queen \u2013 Don't Stop Me Now (Official Video)",
        "Queen",
        "Don't Stop Me Now",
      ],
      ["Maroon 5", "Maroon 5 - Sugar | Official Video", "Maroon 5", "Sugar"],
      ["Eminem", "Eminem - Lose Yourself [HD]", "Eminem", "Lose Yourself"],
      ["Lyrical Lemonade", "Ed Sheeran - Perfect (Lyrics)", "Ed Sheeran", "Perfect"],
      ["Ed Sheeran", "Ed Sheeran - Perfect (Letra/Lyrics)", "Ed Sheeran", "Perfect"],
      [
        "Glass Animals",
        "Glass Animals - Heat Waves (Official Visualiser)",
        "Glass Animals",
        "Heat Waves",
      ],
      ["Maroon 5", "Maroon 5 - Sugar (Official Music Video) [4K Upgrade]", "Maroon 5", "Sugar"],
      [
        "Rick Astley",
        "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)",
        "Rick Astley",
        "Never Gonna Give You Up",
      ],
      [
        "Official\u9AED\u7537dism",
        "Official\u9AED\u7537dism - Pretender\uFF3BOfficial Video\uFF3D",
        "Official\u9AED\u7537dism",
        "Pretender",
      ],
      [
        "YOASOBI",
        "YOASOBI\u300C\u591C\u306B\u99C6\u3051\u308B\u300D Official Music Video",
        "YOASOBI",
        "\u591C\u306B\u99C6\u3051\u308B",
      ],
      ["Artist", "[MV] Artist - Song", "Artist", "Song"],
      ["Taylor Swift", 'Taylor Swift - "Blank Space"', "Taylor Swift", "Blank Space"],
      [
        "Mark RonsonVEVO",
        "Mark Ronson - Uptown Funk (Official Video) ft. Bruno Mars",
        "Mark Ronson",
        "Uptown Funk ft. Bruno Mars",
      ],
      [
        "Matt Dusk",
        "Charlie's Inferno (60's Version) | Matt Dusk",
        "Matt Dusk",
        "Charlie's Inferno (60's Version)",
      ],
    ];
    for (const [channel, title, artist, song] of cases) {
      expect(normalizeLyricsMetadata({ artist: channel, title }), title).toEqual({
        artist,
        title: song,
      });
    }
  });

  it("keeps the labels of an audio release and titles that end like a video label", () => {
    for (const title of ["Hotel California (2013 Remaster)", "Song (Cover)", "Heavy Metal Audio"]) {
      expect(normalizeLyricsMetadata({ artist: "Artist", title }).title).toBe(title);
    }
  });

  it("keeps a song named like a video label, a fullwidth live tag and a longer channel name", () => {
    expect(normalizeLyricsMetadata({ artist: "Uploader", title: "Artist - Video" })).toEqual({
      artist: "Uploader",
      title: "Artist - Video",
    });
    expect(normalizeLyricsMetadata({ artist: "Uploader", title: "Artist - Song［Live］" })).toEqual(
      {
        artist: "Uploader",
        title: "Artist - Song[Live]",
      },
    );
    expect(normalizeLyricsMetadata({ artist: "Love", title: "Lover - Song" })).toEqual({
      artist: "Love",
      title: "Lover - Song",
    });
  });

  it("strips video labels exposed after removing a channel suffix or quoted title", () => {
    expect(
      normalizeLyricsMetadata({
        artist: "Artist",
        title: "Artist - Song (Official Video) | Artist",
      }),
    ).toEqual({ artist: "Artist", title: "Song" });
    expect(
      normalizeLyricsMetadata({
        artist: "Artist",
        title: "Song (Official Video) | Artist",
      }),
    ).toEqual({ artist: "Artist", title: "Song" });
    expect(
      normalizeLyricsMetadata({
        artist: "Artist",
        title: "Artist「Song (Official Video)」",
      }),
    ).toEqual({ artist: "Artist", title: "Song" });
  });

  it("keeps unrelated artist-title text that has no video descriptor", () => {
    expect(normalizeLyricsMetadata({ artist: "Uploader", title: "Artist - Song" })).toEqual({
      artist: "Uploader",
      title: "Artist - Song",
    });
  });

  it("matches cached durations at the inclusive three-second boundary", () => {
    expect(
      isSameCachedVariant(playbackVariant(media(180_000))!, playbackVariant(media(183_000))!),
    ).toBe(true);
    expect(
      isSameCachedVariant(playbackVariant(media(180_000))!, playbackVariant(media(183_001))!),
    ).toBe(false);
  });

  it("keeps a known active variant when duration disappears, then refreshes when it becomes known", () => {
    const known = playbackVariant(media(180_000));
    const unknown = playbackVariant(media(null));
    expect(startsNewPlaybackVariant(known, unknown)).toBe(false);
    expect(startsNewPlaybackVariant(unknown, known)).toBe(true);
  });

  it("uses duration for lyric variants without breaking song continuity", () => {
    const current = playbackVariant(media(180_000));
    const next = playbackVariant(media(190_000));
    expect(startsNewPlaybackVariant(current, next)).toBe(true);
    expect(isSameSong(current, next)).toBe(true);
  });
});

describe("lyrics display selection", () => {
  it("prefers the romanization of a line when enabled", () => {
    expect(selectLyricsDisplay(result(), "Song", "romanized").lines[0].text).toBe("Romanized");
    expect(selectLyricsDisplay(result(), "Song", "original").lines[0].text).toBe("Original words");
  });

  it("puts the romanization of each word under it in both, as lrc.red pairs them", () => {
    const aizo = result({
      lines: [
        line(1_000, ["愛憎愛憎", "渦", "巻い", "て"], {
          romanized: {
            segments: [
              segment(1_000, 1_500, "aizou aizou"),
              segment(1_500, 2_000, "uzu"),
              segment(2_000, 2_500, "mai"),
              segment(2_500, 3_000, "te"),
            ],
          },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(aizo, "Song", "both").lines;
    expect(displayed.text).toBe("愛憎愛憎 渦 巻い て");
    expect(displayed.segments?.map((s) => s.reading)).toEqual(["aizou aizou", "uzu", "mai", "te"]);
    expect(displayed).not.toHaveProperty("romanization");
  });

  it("skips the reading of a word the romanization only repeats", () => {
    const mixed = result({
      lines: [
        line(1_000, ["LUV", "愛"], {
          romanized: { segments: [segment(1_000, 1_500, "LUV "), segment(1_500, 2_000, "ai")] },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(mixed, "Song", "both").lines;
    expect(displayed.segments?.map((s) => s.reading)).toEqual([undefined, "ai"]);
  });

  it("spaces romanized chunks that lrc.red left unspaced, in every script that shows them", () => {
    const aizo = result({
      lines: [
        line(1_000, ["大東京", "狂", "騒"], {
          romanized: {
            segments: [
              segment(1_000, 1_500, "daitoukyou"),
              segment(1_500, 2_000, "kyou"),
              segment(2_000, 2_500, "sou"),
            ],
          },
          translation: "Singing the great Tokyo frenzy song",
        }),
      ],
    });
    const [romanized] = selectLyricsDisplay(aizo, "Song", "romanized").lines;
    expect(romanized.text).toBe("daitoukyou kyou sou");
    expect(romanized.translation).toBe("Singing the great Tokyo frenzy song");
    const [both] = selectLyricsDisplay(aizo, "Song", "both").lines;
    expect(both.segments?.map((s) => s.reading)).toEqual(["daitoukyou", "kyou", "sou"]);
  });

  it("leaves provider spacing and Latin syllables alone", () => {
    const spaced = result({
      lines: [
        line(1_000, ["夜", "に"], {
          romanized: { segments: [segment(1_000, 1_500, "yoru "), segment(1_500, 2_000, "ni")] },
        }),
        line(3_000, ["Some", "one"], {
          segments: [segment(3_000, 3_500, "Some"), segment(3_500, 4_000, "one")],
          romanized: { segments: [segment(3_000, 3_500, "Some"), segment(3_500, 4_000, "one")] },
        }),
      ],
    });
    const lines = selectLyricsDisplay(spaced, "Song", "romanized").lines;
    expect(lines.map((l) => l.text)).toEqual(["yoru ni", "Someone"]);
  });

  it("pairs the readings of background vocals too", () => {
    const duet = result({
      lines: [
        line(1_000, ["愛", "て"], {
          background: [segment(1_200, 1_800, "友")],
          romanized: {
            segments: [segment(1_000, 1_500, "ai "), segment(1_500, 2_000, "te")],
            background: [segment(1_200, 1_800, "tomo")],
          },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(duet, "Song", "both").lines;
    expect(displayed.background?.map((s) => s.reading)).toEqual(["tomo"]);
  });

  it("does not offer a romanization that only repeats the lyrics", () => {
    const echo = result({
      lines: [
        line(1_000, ["Just", "you"], {
          romanized: { segments: [segment(1_000, 2_000, "just you")] },
        }),
      ],
    });
    expect(hasRomanization(echo)).toBe(false);
    const [displayed] = selectLyricsDisplay(echo, "Song", "both").lines;
    expect(displayed).not.toHaveProperty("romanization");
    expect(displayed.segments?.some((s) => s.reading)).toBe(false);
  });

  it("shows a romanized line when a word sync re-split the words and they no longer pair", () => {
    const synced = result({
      lines: [
        line(1_000, ["愛", "憎", "て"], {
          romanized: { segments: [segment(1_000, 1_500, "ai "), segment(1_500, 2_500, "zou te")] },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(synced, "Song", "both").lines;
    expect(displayed.romanization).toBe("ai zou te");
    expect(displayed.segments?.some((s) => s.reading)).toBe(false);
  });

  it("falls back to a romanized line under lyrics whose words are not paired", () => {
    const [displayed] = selectLyricsDisplay(result(), "Song", "both").lines;
    expect(displayed.text).toBe("Original words");
    expect(displayed.romanization).toBe("Romanized");
    expect(displayed.segments?.some((s) => s.reading)).toBe(false);
    expect(selectLyricsDisplay(result(), "Song", "original").lines[0]).not.toHaveProperty(
      "romanization",
    );
  });

  it("keeps the original text of a line the romanization skips", () => {
    const lyrics = result({ lines: [line(1_000, ["Skipped"]), result().lines[0]] });
    const displayed = selectLyricsDisplay(lyrics, "Song", "romanized").lines;
    expect(displayed.map((displayedLine) => displayedLine.text)).toEqual(["Skipped", "Romanized"]);
  });

  it("times the words of a line with the romanized words", () => {
    const lyrics = result({
      lines: [
        line(1_000, ["夢", "なら"], {
          romanized: {
            segments: [segment(1_000, 1_500, "Yume "), segment(1_500, 2_000, "nara")],
          },
        }),
      ],
    });
    expect(selectLyricsDisplay(lyrics, "Song", "romanized").lines[0]).toMatchObject({
      text: "Yume nara",
      words: ["Yume", "nara"],
      segments: [segment(1_000, 1_500, "Yume "), segment(1_500, 2_000, "nara")],
    });
  });

  it("moves a romanization timed as a whole with the words of the original", () => {
    const lyrics = result({
      lines: [
        line(1_000, ["あなた", "わかって"], {
          romanized: { segments: [segment(1_000, 2_000, "Anata wa wakatte")] },
        }),
      ],
    });

    const [displayed] = selectLyricsDisplay(lyrics, "Song", "romanized").lines;

    expect(displayed.text).toBe("Anata wa wakatte");
    expect(displayed.segments?.map((piece) => piece.text)).toEqual(["Anata ", "wa ", "wakatte"]);
    // The words fill the line from its start to its end.
    expect(displayed.segments?.[0].startMs).toBe(1_000);
    expect(displayed.segments?.[2].endMs).toBe(2_000);
  });

  it("leaves a romanization that is already timed word by word alone", () => {
    const own = [segment(1_000, 1_500, "Yume "), segment(1_500, 2_000, "nara")];
    const lyrics = result({
      lines: [line(1_000, ["夢", "なら"], { romanized: { segments: own } })],
    });
    expect(selectLyricsDisplay(lyrics, "Song", "romanized").lines[0].segments).toEqual(own);
  });

  it("keeps background vocals when the romanization has none of its own", () => {
    const background = [segment(1_200, 1_800, "(ooh)")];
    const lyrics = result({
      lines: [
        line(1_000, ["あなた"], {
          background,
          romanized: { segments: [segment(1_000, 1_500, "Anata")] },
        }),
      ],
    });

    expect(selectLyricsDisplay(lyrics, "Song", "romanized").lines[0]).toMatchObject({
      text: "Anata",
      background,
    });
    expect(selectLyricsDisplay(lyrics, "Song", "original").lines[0].background).toEqual(background);
  });

  it("shows the background vocals of the romanization when it has them", () => {
    const romanizedBackground = [segment(1_200, 1_800, "(uu)")];
    const lyrics = result({
      lines: [
        line(1_000, ["あなた"], {
          background: [segment(1_200, 1_800, "(ooh)")],
          romanized: {
            segments: [segment(1_000, 1_500, "Anata")],
            background: romanizedBackground,
          },
        }),
      ],
    });

    expect(selectLyricsDisplay(lyrics, "Song", "romanized").lines[0].background).toEqual(
      romanizedBackground,
    );
  });

  it("fills words only for songs whose words are timed", () => {
    const wholeLine = result({
      wordTimed: false,
      lines: [{ ...line(1_000, ["Hello world"]), endMs: 3_000 }],
    });
    expect(selectLyricsDisplay(wholeLine, "Song", "original").lines[0].segments).toBeUndefined();
    expect(selectLyricsDisplay(result(), "Song", "original").lines[0].segments).toHaveLength(2);
  });

  it("carries the singer, background vocals and translation of each line", () => {
    const background = [segment(1_200, 1_800, "(ooh)")];
    const lyrics = result({
      lines: [line(1_000, ["Lead"], { voice: 1, background, translation: "Guida" })],
    });
    expect(selectLyricsDisplay(lyrics, "Song", "original").lines[0]).toMatchObject({
      voice: 1,
      background,
      translation: "Guida",
    });

    const plain = result({ lines: [line(1_000, ["Plain"])] });
    expect(selectLyricsDisplay(plain, "Song", "original").lines[0]).not.toHaveProperty(
      "translation",
    );
    expect(selectLyricsDisplay(plain, "Song", "original").lines[0]).not.toHaveProperty(
      "background",
    );
  });

  it("inserts an introduction only after the three-second boundary", () => {
    const startingAt = (startMs: number) =>
      selectLyricsDisplay(result({ lines: [line(startMs, ["Hello"])] }), "Song", "original").lines;
    expect(startingAt(3_000)[0].text).toBe("Hello");
    expect(startingAt(3_001)[0]).toMatchObject({
      timeMs: 0,
      endTimeMs: 3_001,
      text: "♪",
      words: [],
    });
  });

  it("ends a line where it ends, but not before a short line has been seen", () => {
    const lyrics = result({
      wordTimed: false,
      lines: [
        { ...line(0, ["First"]), endMs: 4_000 },
        { ...line(5_000, ["Blink"]), endMs: 5_050 },
      ],
    });
    const [first, second] = selectLyricsDisplay(lyrics, "Song", "original").lines;
    expect(first.endTimeMs).toBe(4_000);
    expect(second.endTimeMs).toBe(5_320);
  });

  it("shows a variant notice for a title with no lyrics", () => {
    expect(selectLyricsDisplay(result({ lines: [] }), "Song (slowed)", "romanized")).toMatchObject({
      mode: "excluded",
      notice: "Slowed - No Lyrics",
      lines: [],
    });
    expect(selectLyricsDisplay(null, "Song", "romanized")).toMatchObject({
      mode: "missing",
      lines: [],
    });
  });

  it("recognizes instrumental and combined variant titles", () => {
    expect(getLocalLyricsNotice("Song instrumental")).toBe("Instrumental");
    expect(selectLyricsDisplay(null, "Song instrumental", "romanized")).toMatchObject({
      mode: "instrumental",
      notice: "Instrumental",
    });
    expect(getLocalLyricsNotice("Song slowed down + reverberated")).toBe(
      "Slowed + Reverb - No Lyrics",
    );
  });

  it("reports a definitive provider miss as missing, never as an error", () => {
    expect(selectLyricsDisplay(null, "Song", "original")).toMatchObject({
      mode: "missing",
      lines: [],
    });
    expect(selectLyricsDisplay(result({ lines: [] }), "Song", "original").mode).toBe("missing");
  });
});

describe("empty state", () => {
  it("titles an error and a miss", () => {
    expect(lyricsEmptyState("error").title).toBe("Unable to search for lyrics.");
    expect(lyricsEmptyState("missing").title).toBe("No lyrics found.");
  });
});

describe("romanization and translation", () => {
  it("is found when any line has one", () => {
    expect(hasRomanization(result())).toBe(true);
    expect(hasTranslation(result())).toBe(true);
    const plain = result({ lines: [line(1_000, ["Plain"])] });
    expect(hasRomanization(plain)).toBe(false);
    expect(hasTranslation(plain)).toBe(false);
    expect(hasRomanization(null)).toBe(false);
  });

  describe("after a word sync", () => {
    const synced = (starts: number[]) =>
      result({ lines: starts.map((start) => line(start, ["Synced", "words"])) });
    const previous = () =>
      result({
        wordTimed: false,
        lines: [
          { ...line(1_000, ["A"]), romanized: { segments: [segment(1_000, 1_500, "A")] } },
          { ...line(4_000, ["B"]), translation: "Bee" },
        ],
      });

    it("gives the synced lines the tracks the song had", () => {
      const carried = carryOverTracks(synced([1_200, 4_100]), previous());

      // The synced line lasts twice as long as the line it follows, and the track with it.
      expect(carried.lines[0].romanized).toEqual({ segments: [segment(1_200, 2_200, "A")] });
      expect(carried.lines[0].translation).toBeUndefined();
      expect(carried.lines[1].translation).toBe("Bee");
      expect(carried.lines[1].segments).toEqual(synced([1_200, 4_100]).lines[1].segments);
    });

    it("matches lines by time when the sync has a different number of them", () => {
      const carried = carryOverTracks(synced([1_300, 2_900, 4_100]), previous());

      expect(carried.lines[0].romanized).toEqual({ segments: [segment(1_300, 2_300, "A")] });
      expect(carried.lines[1].romanized).toBeUndefined();
      expect(carried.lines[1].translation).toBeUndefined();
      expect(carried.lines[2].translation).toBe("Bee");
    });

    it("never uses a track on a line that starts far from it", () => {
      const drifted = synced([1_000, 9_000]);
      const carried = carryOverTracks(drifted, previous());

      expect(carried.lines[0].romanized).toBeDefined();
      expect(carried.lines[1].translation).toBeUndefined();

      const nothingNear = synced([20_000]);
      expect(carryOverTracks(nothingNear, previous())).toBe(nothingNear);
    });

    it("carries each track on its own when the synced line already has the other", () => {
      const withTranslation = result({
        lines: [line(1_000, ["Synced", "words"], { translation: "Own translation" })],
      });
      const carried = carryOverTracks(withTranslation, previous());

      expect(carried.lines[0].translation).toBe("Own translation");
      expect(carried.lines[0].romanized).toBeDefined();

      const withRomanization = result({
        lines: [
          line(4_000, ["Synced", "words"], {
            romanized: { segments: [segment(4_000, 5_000, "B")] },
          }),
        ],
      });
      const other = carryOverTracks(withRomanization, previous());

      expect(other.lines[0].romanized).toEqual({ segments: [segment(4_000, 5_000, "B")] });
      expect(other.lines[0].translation).toBe("Bee");
    });

    it("keeps the singer and the background vocals of the song, timed to the synced line", () => {
      const duet = result({
        wordTimed: false,
        lines: [line(1_000, ["A"], { voice: 1, background: [segment(1_100, 1_300, "(oh)")] })],
      });
      const carried = carryOverTracks(synced([1_200]), duet);

      expect(carried.lines[0].voice).toBe(1);
      expect(carried.lines[0].background).toEqual([segment(1_400, 1_800, "(oh)")]);
    });

    it("leaves the sync alone when it has tracks of its own or the song had none", () => {
      const own = result();
      expect(carryOverTracks(own, previous())).toBe(own);

      const plain = synced([1_000, 4_000]);
      const untracked = result({ lines: [line(1_000, ["A"]), line(4_000, ["B"])] });
      expect(carryOverTracks(plain, untracked)).toBe(plain);
      expect(carryOverTracks(plain, null)).toBe(plain);
    });
  });
});

describe("resolveActiveLineIndex", () => {
  const lines = [{ timeMs: 0 }, { timeMs: 5_000 }, { timeMs: 10_000 }, { timeMs: 15_000 }];

  it("holds the current line across small backward jitter while playing", () => {
    // Just crossed onto line 2, then one frame reports 100 ms before it.
    expect(resolveActiveLineIndex(lines, 10_010, 2, true)).toBe(2);
    expect(resolveActiveLineIndex(lines, 9_900, 2, true)).toBe(2);
  });

  it("moves back on a real seek or restart while playing", () => {
    expect(resolveActiveLineIndex(lines, 9_000, 2, true)).toBe(1);
    expect(resolveActiveLineIndex(lines, 1_200, 3, true)).toBe(0);
  });

  it("always moves forward while playing", () => {
    expect(resolveActiveLineIndex(lines, 15_100, 1, true)).toBe(3);
    expect(resolveActiveLineIndex(lines, 10_000, 2, true)).toBe(2);
  });

  it("follows the position freely when paused", () => {
    expect(resolveActiveLineIndex(lines, 9_900, 2, false)).toBe(1);
    expect(resolveActiveLineIndex(lines, 100, 3, false)).toBe(0);
  });

  it("accepts any out-of-range highlight, such as after the lyrics reload", () => {
    expect(resolveActiveLineIndex(lines, 9_900, -1, true)).toBe(1);
    expect(resolveActiveLineIndex(lines, 9_900, 9, true)).toBe(1);
    expect(resolveActiveLineIndex([], 9_900, 2, true)).toBe(-1);
  });

  it("moves back when the position sits inside the previous line of dense lyrics", () => {
    const dense = [{ timeMs: 0 }, { timeMs: 5_000 }, { timeMs: 5_400 }];
    // 300 ms into the previous line: a real step back, not jitter.
    expect(resolveActiveLineIndex(dense, 5_100, 2, true)).toBe(1);
  });

  it("still holds across jitter on dense lyrics", () => {
    const dense = [{ timeMs: 0 }, { timeMs: 5_000 }, { timeMs: 5_400 }];
    // 50 ms before the current line: one frame of backward jitter.
    expect(resolveActiveLineIndex(dense, 5_350, 2, true)).toBe(2);
  });

  it("moves back past several lines even inside the jitter window", () => {
    const dense = [{ timeMs: 0 }, { timeMs: 5_000 }, { timeMs: 5_100 }, { timeMs: 5_200 }];
    // Only a single-line flicker is held; landing two lines back is a real step.
    expect(resolveActiveLineIndex(dense, 5_050, 3, true)).toBe(1);
  });

  it("follows the position directly after a lyrics reload clears the highlight", () => {
    // applyLyrics resets the highlight, so a word-sync shift (line 2 moved
    // 9000 -> 10000) follows the position instead of holding the stale line.
    const reloaded = [{ timeMs: 0 }, { timeMs: 5_000 }, { timeMs: 10_000 }];
    expect(resolveActiveLineIndex(reloaded, 9_600, -1, true)).toBe(1);
  });
});

describe("resolveWordPosition", () => {
  it("holds the fill across a small backward step while playing", () => {
    expect(resolveWordPosition(9_700, 10_000, true)).toBe(10_000);
  });

  it("follows forward motion, a seek back and a paused position", () => {
    expect(resolveWordPosition(10_016, 10_000, true)).toBe(10_016);
    expect(resolveWordPosition(8_000, 10_000, true)).toBe(8_000);
    expect(resolveWordPosition(9_700, 10_000, false)).toBe(9_700);
  });
});

describe("syncIdleDelay", () => {
  const plain = [{ timeMs: 1_000 }, { timeMs: 5_000 }];
  const timed = [
    {
      timeMs: 1_000,
      segments: [segment(1_000, 1_400, "a "), segment(2_000, 2_400, "b")],
      background: [segment(2_600, 2_800, "(c)")],
    },
    { timeMs: 5_000 },
  ];

  it("runs every frame while a lead or background word fills", () => {
    expect(syncIdleDelay(timed, 0, 1_000, 1)).toBe(0);
    expect(syncIdleDelay(timed, 0, 1_399, 1)).toBe(0);
    expect(syncIdleDelay(timed, 0, 2_700, 1)).toBe(0);
  });

  it("sleeps between words and lines, waking ahead of the next one", () => {
    expect(syncIdleDelay(timed, 0, 1_400, 1)).toBe(SYNC_IDLE_MAX_MS);
    expect(syncIdleDelay(timed, 0, 1_900, 1)).toBe(60);
    expect(syncIdleDelay(plain, 0, 4_900, 1)).toBe(60);
    expect(syncIdleDelay(plain, 0, 4_970, 1)).toBe(0);
  });

  it("shortens the sleep for faster playback", () => {
    expect(syncIdleDelay(plain, 0, 4_800, 2)).toBe(60);
    expect(syncIdleDelay(plain, 0, 4_900, null)).toBe(60);
  });

  it("caps the sleep with no lines or none left", () => {
    expect(syncIdleDelay([], -1, 0, 1)).toBe(SYNC_IDLE_MAX_MS);
    expect(syncIdleDelay(plain, 1, 9_000, 1)).toBe(SYNC_IDLE_MAX_MS);
  });
});

describe("retimeRomanization", () => {
  const original = [segment(0, 1_000, "ab"), segment(2_000, 4_000, "cd")];

  it("lays the romanized words over the original ones by text length", () => {
    const retimed = retimeRomanization(original, [segment(0, 4_000, "aa bb cc dd")]);

    expect(retimed).toEqual([
      segment(0, 500, "aa "),
      segment(500, 1_000, "bb "),
      segment(2_000, 3_000, "cc "),
      segment(3_000, 4_000, "dd"),
    ]);
  });

  it("lets a word that spans two original words run across the gap", () => {
    const retimed = retimeRomanization(original, [segment(0, 4_000, "aaaaaa bb")]);

    expect(retimed.map((word) => [word.startMs, word.endMs])).toEqual([
      [0, 3_000],
      [3_000, 4_000],
    ]);
  });

  it("keeps the romanization as it is when there is nothing to time it by", () => {
    const whole = [segment(0, 1_000, "kyou")];
    expect(retimeRomanization([segment(0, 1_000, " ")], whole)).toBe(whole);
    expect(retimeRomanization(original, [segment(0, 1_000, " ")])).toEqual([
      segment(0, 1_000, " "),
    ]);
  });
});

describe("isLatinOnlyLine", () => {
  it("accepts Latin letters with accents and ignores everything else", () => {
    expect(isLatinOnlyLine("Just you…")).toBe(true);
    expect(isLatinOnlyLine("Voilà")).toBe(true);
    expect(isLatinOnlyLine("過去しがみ疾走 Yeah")).toBe(false);
    expect(isLatinOnlyLine("どの私も私よ")).toBe(false);
  });

  it("needs at least one letter", () => {
    expect(isLatinOnlyLine("♪")).toBe(false);
    expect(isLatinOnlyLine("…")).toBe(false);
    expect(isLatinOnlyLine("123")).toBe(false);
  });
});

describe("isRedundantTranslation", () => {
  it("spots a translation that repeats the displayed line", () => {
    expect(isRedundantTranslation("Spinning Spinning", "Spinning Spinning")).toBe(true);
    expect(isRedundantTranslation("Spinning Spinning", "  spinning SPINNING ")).toBe(true);
    expect(isRedundantTranslation("夢", "夢")).toBe(true);
  });

  it("spots lrc.red's English echo of a Latin line", () => {
    // GO GHOST (King Gnu) L1/L6/L48: the "translation" of "just u…" is "Just you…".
    expect(isRedundantTranslation("just u…", "Just you…", "just u…")).toBe(true);
    // In Romanized mode the displayed line is the romanization, same echo.
    expect(isRedundantTranslation("Just u...", "Just you…", "just u…")).toBe(true);
  });

  it("keeps genuine translations of Japanese lines", () => {
    // GO GHOST L3, in both modes.
    expect(
      isRedundantTranslation(
        "壊れかけの日々さえも",
        "Even the days that were falling apart",
        "壊れかけの日々さえも",
      ),
    ).toBe(false);
    expect(
      isRedundantTranslation(
        "kowarekake no hibi sae mo",
        "Even the days that were falling apart",
        "壊れかけの日々さえも",
      ),
    ).toBe(false);
  });

  it("keeps a real translation between two Latin-script languages", () => {
    // La Vie En Rose: French into English is worth showing.
    expect(
      isRedundantTranslation(
        "Des yeux qui font baisser les miens",
        "Eyes that make me lower mine",
        "Des yeux qui font baisser les miens",
      ),
    ).toBe(false);
  });

  it("keeps a non-Latin translation of a Latin line", () => {
    expect(isRedundantTranslation("Hello", "こんにちは", "Hello")).toBe(false);
  });

  it("measures similarity on the edit distance, not shared letters", () => {
    // Four substitutions in ten letters is a similarity of exactly 0.6.
    expect(isRedundantTranslation("abcdefghij", "abcdZZZZij", "abcdefghij")).toBe(true);
    // Five substitutions fall below it.
    expect(isRedundantTranslation("abcdefghij", "abcZZZZZij", "abcdefghij")).toBe(false);
    // Six substitutions in fifteen letters is again exactly 0.6.
    expect(isRedundantTranslation("abcdefghijklmno", "abcdeZZZZZZlmno", "abcdefghijklmno")).toBe(
      true,
    );
    // Seven fall below it.
    expect(isRedundantTranslation("abcdefghijklmno", "abcdeZZZZZZZmno", "abcdefghijklmno")).toBe(
      false,
    );
    // A length that is not a multiple of five: 4/11 is 0.636, 5/11 is 0.545.
    expect(isRedundantTranslation("abcdefghijk", "abcdZZZZijk", "abcdefghijk")).toBe(true);
    expect(isRedundantTranslation("abcdefghijk", "abcdZZZZZjk", "abcdefghijk")).toBe(false);
    // Repeated characters are counted, not treated as a set of letters.
    expect(isRedundantTranslation("aaaaaa", "bbbbbb", "aaaaaa")).toBe(false);
    expect(isRedundantTranslation("aaaaaa", "aaaaab", "aaaaaa")).toBe(true);
    // The same letters in another order share every character but are no echo.
    expect(isRedundantTranslation("abcdefghij", "jihgfedcba", "abcdefghij")).toBe(false);
  });

  it("keeps a genuine short translation while exact short echoes stay redundant", () => {
    // "Non" (fr) vs "No" (en) folds short with similarity 0.667: a real
    // translation, not an echo.
    expect(isRedundantTranslation("Non", "No", "Non")).toBe(false);
    // The short-line rule is still the exact fold match.
    expect(isRedundantTranslation("No", "no", "No")).toBe(true);
  });
});

describe("translation display", () => {
  it("drops a translation that only echoes the line, in either script mode", () => {
    const echo = result({
      lines: [
        line(1_000, ["just ", "u…"], {
          romanized: { segments: [segment(1_000, 1_500, "Just "), segment(1_500, 2_000, "u...")] },
          translation: "Just you…",
        }),
      ],
    });
    expect(selectLyricsDisplay(echo, "Song", "original").lines[0]).not.toHaveProperty(
      "translation",
    );
    expect(selectLyricsDisplay(echo, "Song", "romanized").lines[0]).not.toHaveProperty(
      "translation",
    );
  });

  it("shows one main line with the translation as a secondary line", () => {
    const kanji: LyricsResultLine = {
      startMs: 1_000,
      endMs: 2_000,
      voice: 0,
      segments: [segment(1_000, 1_500, "壊"), segment(1_500, 2_000, "れ")],
      romanized: { segments: [segment(1_000, 2_000, "Koware")] },
      translation: "To break",
    };
    const lyrics = result({ lines: [kanji] });
    // Romanized mode: the romanization is the main line, never beside the kanji.
    expect(selectLyricsDisplay(lyrics, "Song", "romanized").lines[0]).toMatchObject({
      text: "Koware",
      translation: "To break",
    });
    // Original mode: the kanji is the main line, same secondary translation.
    expect(selectLyricsDisplay(lyrics, "Song", "original").lines[0]).toMatchObject({
      text: "壊れ",
      translation: "To break",
    });
  });
});

describe("romanized spacing", () => {
  it("concatenates syllables of one word and separates words as lrc.red breaks them", () => {
    // GO GHOST L3 shapes: adjacent spans are syllables, spaced spans are words.
    const lyrics = result({
      lines: [
        line(1_000, ["壊", "れ", "かけ", "の", "日々", "さ", "え", "も"], {
          romanized: {
            segments: [
              segment(1_000, 1_200, "kowa"),
              segment(1_200, 1_400, "re"),
              segment(1_400, 1_600, "kake "),
              segment(1_600, 1_800, "no "),
              segment(1_800, 2_000, "hibi "),
              segment(2_000, 2_200, "sa"),
              segment(2_200, 2_400, "e "),
              segment(2_400, 2_600, "mo"),
            ],
          },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(lyrics, "Song", "romanized").lines;
    expect(displayed.text).toBe("kowarekake no hibi sae mo");
    expect(displayed.words).toEqual(["kowarekake", "no", "hibi", "sae", "mo"]);
    expect(displayed.segments?.map((piece) => piece.text)).toEqual([
      "kowa",
      "re",
      "kake ",
      "no ",
      "hibi ",
      "sa",
      "e ",
      "mo",
    ]);
  });

  it("rebuilds a whole-line romanization with single spaces between its words", () => {
    const lyrics = result({
      lines: [
        line(1_000, ["あなた", "わかって"], {
          romanized: { segments: [segment(1_000, 2_000, "  Anata   wa wakatte  ")] },
        }),
      ],
    });
    const [displayed] = selectLyricsDisplay(lyrics, "Song", "romanized").lines;
    expect(displayed.text).toBe("Anata wa wakatte");
    expect(displayed.segments?.map((piece) => piece.text)).toEqual(["Anata ", "wa ", "wakatte"]);
  });
});
