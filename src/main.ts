import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "@fontsource-variable/nunito";
import "@fontsource-variable/source-sans-3";
import "./styles.css";
import { formatAccelerator, keyboardEventToAccelerator } from "./hotkeys";
import { icons, toastIcon } from "./icons";
import { buildFeedbackIssue, type FeedbackReport } from "./feedback";
import { LANGUAGES, setLanguage, t } from "./i18n";
import { clearForNewVersion, createLyricsCache } from "./lyrics-cache";
import { LyricsRetryBudget, loadLyricsResult, requestWordTiming } from "./lyrics-loader";
import {
  getLocalLyricsNotice,
  hasRomanization,
  isSameSong,
  lyricsEmptyState,
  normalizeDisplayMetadata,
  normalizeLyricsMetadata,
  playbackVariant,
  resolveActiveLineIndex,
  resolveWordPosition,
  selectLyricsDisplay,
  startsNewPlaybackVariant,
  syncIdleDelay,
  variantToken,
  type LyricLine,
  type LyricSegment,
  type LyricsMode,
  type LyricsResult,
  type LyricsResultLine,
  type PlaybackVariant,
} from "./lyrics";
import { PlaybackClock, PAUSE_POSITION_TOLERANCE_MS } from "./playback-clock";
import {
  decodeSettings,
  DEFAULT_HOTKEYS,
  isHexColor,
  normalizeHexColor,
  PLATFORM,
  type BackdropMaterial,
  type HotkeyAction,
  type SettingsState,
} from "./settings";

type ResizeDirection = Parameters<ReturnType<typeof getCurrentWindow>["startResizeDragging"]>[0];
// Windows composes the overlay with Acrylic; macOS uses the closest Liquid
// Glass variants, so each platform is labelled in its own terms. The Windows
// Mica entry is legacy only: Windows offers no glass choice and stored Mica
// settings migrate back to Acrylic, while macOS keeps Clear and Regular.
const MATERIAL_COPY: Record<
  typeof PLATFORM,
  Record<BackdropMaterial, { label: string; description: string }>
> = {
  windows: {
    acrylic: {
      label: "Acrylic",
      description: "Live frosted-glass blur of windows behind the overlay.",
    },
    mica: {
      label: "Mica",
      description: "Efficient opaque backdrop tinted from your desktop wallpaper.",
    },
  },
  macos: {
    acrylic: {
      label: "Clear",
      description: "Lightly frosted glass that reveals more of the windows behind the overlay.",
    },
    mica: {
      label: "Regular",
      description: "Standard glass with a heavier frosted finish.",
    },
  },
};

const materialCopy = MATERIAL_COPY[PLATFORM];
document.documentElement.dataset.platform = PLATFORM;
const osName = PLATFORM === "macos" ? "macOS" : "Windows";

type MediaState = {
  hasSession: boolean;
  isPlaying: boolean;
  status: string;
  title: string;
  artist: string;
  album: string;
  sourceApp: string;
  positionMs: number;
  durationMs: number | null;
  playbackRate: number | null;
  playingSessionCount: number;
};

type HotkeyStatus = {
  action: string;
  accelerator: string;
  registered: boolean;
  error: string | null;
  conflictAction: string | null;
};

let hotkeyStatuses: HotkeyStatus[] = [];

/** English; shown through `t`. */
const HOTKEY_ACTION_LABELS: Record<HotkeyAction, string> = {
  pinned: "Pin overlay",
  next: "Next song",
  previous: "Previous song",
  playPause: "Play / pause",
  volumeUp: "Volume up",
  volumeDown: "Volume down",
};

const ACCENT_PRESETS = [
  "#FF8A65",
  "#FFD166",
  "#7EE0B5",
  "#6FB7FF",
  "#B79CFF",
  "#FF8FC7",
  "#F6F0E8",
  "#5C5566",
];
// The wheel's rim is a quarter white, so dragging tops out at 75% saturation.
const WHEEL_MAX_SATURATION = 0.75;

/** Small pictures at each end of a slider that show what moving it does. */
const SLIDER_ENDS = {
  opacity: [
    `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2 2"/></svg>`,
    `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" fill="currentColor"/></svg>`,
  ],
  blur: [
    `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4" fill="currentColor"/></svg>`,
    `<i class="blur-dot"></i>`,
  ],
  size: [`<b class="size-small">A</b>`, `<b class="size-large">A</b>`],
  spacing: [
    `<svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 5.5h10M3 8h10M3 10.5h10"/></svg>`,
    `<svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 2.5h10M3 8h10M3 13.5h10"/></svg>`,
  ],
} as const;

const ARROW_KEYCAPS: Record<string, string> = {
  "Left Arrow": "←",
  "Right Arrow": "→",
  "Up Arrow": "↑",
  "Down Arrow": "↓",
};

const SETTINGS_STORAGE_KEY = "music-companion-settings";
const MAIN_WINDOW_GEOMETRY_STORAGE_KEY = "music-companion-main-window-geometry-v2";
const POLLING_INTERVAL_MS = 2_000;
const RESUME_CONFIRMATION_DELAY_MS = 250;
// Just over the second the clock waits for before it believes a jump in position.
const DISCONTINUITY_CONFIRMATION_DELAY_MS = 1_100;
const demoState: MediaState = {
  hasSession: true,
  isPlaying: true,
  status: "Playing",
  title: "Midnight Driver",
  artist: "Music Companion",
  album: "Local Preview",
  sourceApp: "Preview",
  positionMs: 36750,
  durationMs: 184000,
  playbackRate: 1,
  playingSessionCount: 1,
};

/** A preview line whose words share the line's time evenly. */
function demoLine(
  startMs: number,
  endMs: number,
  text: string,
  extras: Partial<LyricsResultLine> = {},
): LyricsResultLine {
  const words = text.split(" ");
  const step = (endMs - startMs) / words.length;
  return {
    startMs,
    endMs,
    voice: 0,
    segments: words.map((word, index) => ({
      startMs: Math.round(startMs + index * step),
      endMs: Math.round(startMs + (index + 1) * step),
      text: index < words.length - 1 ? `${word} ` : word,
    })),
    ...extras,
  };
}

const demoResult: LyricsResult = {
  trackName: demoState.title,
  artistName: demoState.artist,
  albumName: demoState.album,
  duration: 184,
  wordTimed: true,
  lines: [
    demoLine(12_200, 16_800, "The window catches the rhythm"),
    demoLine(23_400, 27_600, "Every line finds its light", {
      voice: 1,
      background: [{ startMs: 25_500, endMs: 27_600, text: "(its light)" }],
    }),
    demoLine(36_900, 42_000, "Floating over work and play", {
      translation: "Fluttuando tra lavoro e gioco",
    }),
    demoLine(49_100, 54_000, "Music Companion keeps time"),
    demoLine(63_000, 68_000, "The chorus arrives in color"),
    demoLine(78_400, 84_000, "Then slips back into the night"),
  ],
};

const tauriAvailable = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const appWindow = tauriAvailable ? getCurrentWindow() : null;
const isSettingsWindow =
  appWindow?.label === "settings" ||
  new URLSearchParams(window.location.search).get("view") === "settings";
const lyricCache = createLyricsCache(localStorage);
const lyricsLoaderDeps = {
  cache: lyricCache,
  invoke: (command: string, args: Record<string, unknown>) => invoke(command, args),
};
// Songs already tried for word timing this session, so a failure is not retried on every play.
const wordSyncTried = new Set<string>();
// Word syncs run one at a time, so skipping through songs never floods lrc.red.
let wordSyncQueue: Promise<void> = Promise.resolve();
let wordSyncingTrackKey = "";
// Rust survives frontend reloads during development, so keep request IDs newer
// than any IDs issued by the previous WebView document.
let lyricsRequestId = Date.now();

let settings = loadSettings();
setLanguage(settings.language);
let currentMedia: MediaState = demoState;
let currentPlaybackVariant: PlaybackVariant | null = playbackVariant(demoState);
let currentTrackKey = currentPlaybackVariant ? variantToken(currentPlaybackVariant) : "";
let lyricsLines: LyricLine[] = tauriAvailable
  ? []
  : selectLyricsDisplay(demoResult, demoState.title, "original").lines;
let currentLyricsResult: LyricsResult | null = null;
let activeLineIndex = 2;
let lyricsMode: LyricsMode = tauriAvailable ? "searching" : "synced";
let lyricsNotice = "";
let settingsOpen = false;
let pollTimer = 0;
let animationFrame = 0;
let syncIdleTimer = 0;
const playbackClock = new PlaybackClock(performance.now(), demoState.positionMs);
const demoStartedAtMs = performance.now();
let renderedLyricsKey = "";
let lyricsRenderGeneration = 0;
let lastScrolledLineIndex = -1;
// Word elements of the active line and the progress last written to each.
let activeWordElements: HTMLElement[] = [];
let activeWordProgress: number[] = [];
// The position the word fills were last drawn at, so a clock that steps back does not un-fill them.
let wordPositionMs = 0;
let pollInFlight = false;
let pollQueued = false;
// Each media hotkey press queues one pill, shown when the song or play state it changes arrives.
let pendingHotkeyToasts: { action: string; until: number }[] = [];
const HOTKEY_TOAST_WINDOW_MS = 5_000;
let mediaEventSequence = 0;
let resumeConfirmationTimer = 0;
let discontinuityConfirmationTimer = 0;
// A transient lrc.red failure retries with backoff and then stops, so a single
// stalled lookup never sticks until the next track but also never polls the
// provider forever. The "Try again" button resets the budget.
let lyricsErrorRetryTimer = 0;
const lyricsRetryBudget = new LyricsRetryBudget(15_000, 2);
// What the native window was last given, so a drag of an unrelated slider skips the calls.
// Declared up here because the settings are applied while the module loads.
let appliedInteractivityKey = "";
let renderedChromeKey = "";
let renderedGradientKey = "";
let mainWindowGeometry: { width: number; height: number; x: number; y: number } | null = null;
let geometrySaveTimer = 0;

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <main class="shell">
    <section class="overlay" id="overlay">
      <header class="chrome" id="chrome" data-drag-region>
        <div class="track-meta" data-drag-region>
          <h1 id="title">Music Companion</h1>
          <p id="artist">${t("Waiting for media")}</p>
        </div>
        <div class="window-actions">
          <div class="secondary-actions">
            <button class="icon-button" id="settings-toggle" title="${t("Settings")}" aria-label="${t("Settings")}">
              ${icons.cog}
            </button>
            <button class="icon-button" id="minimize" title="${t("Minimize")}" aria-label="${t("Minimize")}">
              ${icons.minus}
            </button>
            <button class="icon-button" id="maximize" title="${t("Maximize")}" aria-label="${t("Maximize")}">
              ${icons.arrowsPointingOut}
            </button>
          </div>
          <button class="icon-button danger" id="close" title="${t("Hide")}" aria-label="${t("Hide")}">
            ${icons.xMark}
          </button>
          <button class="icon-button compact-menu-toggle" id="compact-menu-toggle" title="${t("Window menu")}" aria-label="${t("Window menu")}" aria-expanded="false">
            ${icons.bars3}
          </button>
          <div class="compact-menu" id="compact-menu" hidden>
            <button data-action="settings">${t("Settings")}</button>
            <button data-action="minimize">${t("Minimize")}</button>
            <button data-action="maximize">${t("Maximize")}</button>
            <button data-action="hide">${t("Hide")}</button>
            <button class="danger" data-action="close">${t("Close")}</button>
          </div>
        </div>
      </header>

      <section class="lyrics-viewport" id="lyrics-viewport" aria-live="polite">
        <div class="lyrics-list" id="lyrics-list"></div>
        <p class="word-sync-status" id="word-sync-status" role="status" hidden>
          <span class="searching-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          ${t("Syncing words")}
        </p>
      </section>

      <aside class="settings-panel" id="settings-panel" hidden>
        <div class="settings-titlebar" data-settings-drag>
          <span class="settings-app-icon" aria-hidden="true">${icons.musicalNote}</span>
          <span class="settings-app-name">Music Companion</span>
          <div class="caption-buttons">
            <button type="button" data-settings-action="minimize" title="${t("Minimize")}" aria-label="${t("Minimize")}">${icons.minus}</button>
            <button type="button" class="caption-close" data-settings-action="close" title="${t("Close")}" aria-label="${t("Close settings")}">${icons.xMark}</button>
          </div>
        </div>
        <header class="settings-header" id="settings-header" data-settings-drag>
          <div class="traffic-lights">
            <button type="button" class="traffic-close" data-settings-action="close" title="${t("Close")}" aria-label="${t("Close settings")}"></button>
            <button type="button" class="traffic-minimize" data-settings-action="minimize" title="${t("Minimize")}" aria-label="${t("Minimize")}"></button>
            <span class="traffic-zoom" aria-hidden="true"></span>
          </div>
          <nav class="settings-tabs" role="tablist" aria-label="${t("Settings sections")}">
            <button type="button" class="key active" role="tab" id="tab-look" data-settings-tab="look" aria-controls="page-look" aria-selected="true">${icons.swatch}${t("Look")}</button>
            <button type="button" class="key" role="tab" id="tab-lyrics" data-settings-tab="lyrics" aria-controls="page-lyrics" aria-selected="false">${icons.musicalNote}${t("Lyrics")}</button>
            <button type="button" class="key" role="tab" id="tab-shortcuts" data-settings-tab="shortcuts" aria-controls="page-shortcuts" aria-selected="false">${icons.keyboard}${t("Shortcuts")}</button>
            <button type="button" class="key" role="tab" id="tab-general" data-settings-tab="general" aria-controls="page-general" aria-selected="false">${icons.cog}${t("General")}</button>
          </nav>
        </header>

        <section class="settings-page" id="page-look" role="tabpanel" aria-labelledby="tab-look" data-settings-page="look">
          <div class="settings-grid">
            <div class="card slider-card">
              ${sliderRow("opacity", t("Background"), 0, 100, 1, "opacity")}
              ${sliderRow("blur-intensity", t("Blur"), 1, 100, 1, "blur")}
              ${sliderRow("font-size", t("Text size"), 0.5, 3, 0.05, "size")}
              ${sliderRow("line-spacing", t("Line spacing"), 20, 240, 10, "spacing")}
            </div>
            <div class="card accent-card" id="accent-card">
              <h3>${t("Accent colour")}</h3>
              <div class="accent-body">
                <div class="wheel-well" id="accent-wheel">
                  <div class="wheel" title="${t("Drag to pick a colour")}"><span class="wheel-handle" id="accent-wheel-handle"></span></div>
                </div>
                <div class="accent-side">
                  <div class="candies" role="group" aria-label="${t("Accent colour presets")}">
                    ${ACCENT_PRESETS.map((color) => `<button type="button" class="candy" style="--candy: ${color}" data-accent-preset="${color}" title="${color}" aria-label="${t("Use {color}", { color })}"></button>`).join("")}
                  </div>
                  <input id="accent-color-hex" class="hex-input" type="text" inputmode="text" maxlength="7" spellcheck="false" aria-label="${t("Accent colour hex value")}" />
                </div>
              </div>
              <label class="setting-row" for="accent-dynamic">
                <span><strong>${t("Change with every song")}</strong><small>${t("Picks a fresh colour for each track")}</small></span>
                <input id="accent-dynamic" class="switch" type="checkbox" role="switch" />
              </label>
            </div>
            <div class="card span" id="backdrop-material-card">
              <h3>${t("Overlay glass")}</h3>
              <div class="choices" id="backdrop-material" role="radiogroup" aria-label="${t("Overlay glass")}">
                ${(PLATFORM === "windows" ? (["acrylic"] as const) : (["acrylic", "mica"] as const)).map((material) => `<button type="button" class="key choice" role="radio" data-backdrop-material="${material}"><span class="choice-pic glass-pic glass-${material}" aria-hidden="true"></span><span class="choice-title">${t(materialCopy[material].label)}</span><span class="choice-description">${t(materialCopy[material].description)}</span></button>`).join("")}
              </div>
            </div>
          </div>
        </section>

        <section class="settings-page" id="page-lyrics" role="tabpanel" aria-labelledby="tab-lyrics" data-settings-page="lyrics" hidden>
          <div class="settings-grid">
            <div class="card span">
              <h3>${t("How lyrics are written")}</h3>
              <div class="choices" id="lyrics-script" role="radiogroup" aria-label="${t("Lyrics script")}">
                <button type="button" class="key choice" role="radio" data-lyrics-script="original"><span class="choice-pic script-pic" aria-hidden="true">夜に駆ける</span><span class="choice-title">${t("Original")}</span><span class="choice-description">${t("As the artist wrote them")}</span></button>
                <button type="button" class="key choice" role="radio" data-lyrics-script="romanized"><span class="choice-pic script-pic" aria-hidden="true">Yoru ni kakeru</span><span class="choice-title">${t("Romanized")}</span><span class="choice-description">${t("In Latin letters, when the song has them")}</span></button>
                <button type="button" class="key choice" role="radio" data-lyrics-script="both"><span class="choice-pic script-pic" aria-hidden="true"><span><ruby>夜<rt>yoru</rt></ruby><ruby>駆<rt>kake</rt></ruby></span></span><span class="choice-title">${t("Original + romanized")}</span><span class="choice-description">${t("Letters under each word. Hides translation")}</span></button>
              </div>
            </div>
            <div class="card span">
              <label class="setting-row" for="show-translation">
                <span><strong>${t("Show translation")}</strong><small id="translation-hint">${t("A second line under each lyric, when there is one")}</small></span>
                <input id="show-translation" class="switch" type="checkbox" role="switch" />
              </label>
              <label class="setting-row" for="word-sync">
                <span><strong>${t("Sync words with AI")} <span class="sparkle">${icons.sparkles}</span></strong><small>${t("Lights up each word as it's sung. The first time takes about 10 seconds per song.")}</small></span>
                <input id="word-sync" class="switch" type="checkbox" role="switch" />
              </label>
            </div>
          </div>
        </section>

        <section class="settings-page" id="page-shortcuts" role="tabpanel" aria-labelledby="tab-shortcuts" data-settings-page="shortcuts" hidden>
          <div class="hotkey-grid">
            ${hotkeyCard("pinned", t("Pin overlay"), t("Clicks go through it"))}
            ${hotkeyCard("playPause", t("Play / pause"))}
            ${hotkeyCard("next", t("Next song"))}
            ${hotkeyCard("previous", t("Previous song"))}
            ${hotkeyCard("volumeUp", t("Volume up"))}
            ${hotkeyCard("volumeDown", t("Volume down"))}
          </div>
          <p class="settings-tip">${t("These work in every app. Click one and press your new combo.")}</p>
        </section>

        <section class="settings-page" id="page-general" role="tabpanel" aria-labelledby="tab-general" data-settings-page="general" hidden>
          <div class="settings-grid">
            <div class="card span">
              <label class="setting-row" for="start-login">
                <span><strong>${t("Open at login")}</strong><small>${t("Start with {os}, so lyrics are there when music is", { os: osName })}</small></span>
                <input id="start-login" class="switch" type="checkbox" role="switch" />
              </label>
              <label class="setting-row" for="start-minimized">
                <span><strong>${t("Start minimized")}</strong><small>${t("Launch hidden in the tray instead of showing the overlay")}</small></span>
                <input id="start-minimized" class="switch" type="checkbox" role="switch" />
              </label>
              <div class="setting-row">
                <span><strong>${t("Saved lyrics")}</strong><small>${t("Kept on this device, so songs load instantly")}</small></span>
                <button type="button" class="key button" id="clear-lyrics-cache">${t("Delete")}</button>
              </div>
              <div class="setting-row">
                <span><strong>${t("Language")}</strong><small>${t("The interface only. Lyrics stay in the song's language")}</small></span>
                <div class="choices language-choices" id="language" role="radiogroup" aria-label="${t("Language")}">
                  ${LANGUAGES.map((language) => `<button type="button" class="key button" role="radio" data-language="${language.value}">${language.label}</button>`).join("")}
                </div>
              </div>
              <div class="setting-row">
                <span><strong>${t("A song is wrong or missing?")}</strong><small>${t("Opens a ready-made report on GitHub with the song and what the app found")}</small></span>
                <button type="button" class="key button" id="send-feedback">${t("Send feedback")}</button>
              </div>
            </div>
          </div>
          <p class="app-version" id="app-version">Music Companion</p>
        </section>
      </aside>
      <div class="resize-handles" aria-hidden="true">
        <span data-resize-direction="North"></span>
        <span data-resize-direction="East"></span>
        <span data-resize-direction="South"></span>
        <span data-resize-direction="West"></span>
        <span data-resize-direction="NorthEast"></span>
        <span data-resize-direction="SouthEast"></span>
        <span data-resize-direction="SouthWest"></span>
        <span data-resize-direction="NorthWest"></span>
      </div>
    </section>
  </main>
  <div class="toast-region" id="toast-region" aria-live="polite" aria-atomic="false"></div>
`;

void renderAppVersion();

if (isSettingsWindow) {
  document.body.classList.add("settings-window");
  settingsOpen = true;
  wireUi();
  wireWindowEvents();
  applySettings();
  renderSettings();
  void syncSettingsAccent();
  void loadHotkeyStatuses();
} else {
  void initializeMainWindowGeometry();
  wireUi();
  wireWindowEvents();
  applySettings();
  renderAll();
  // ponytail: the window is created visible, so it flashes briefly before hiding.
  if (settings.startMinimized) void safeWindowAction(() => appWindow?.hide());
  void syncStartAtLogin();
  // The first lookup waits for a cache that an update has emptied.
  void clearLyricsCacheOnUpdate().finally(schedulePolling);
  startSyncLoop();
  void applySavedHotkeys();
}

/** Looks lyrics up again after an update: its lookup may find or fix what the old one did not. */
async function clearLyricsCacheOnUpdate() {
  if (!tauriAvailable) return;

  try {
    if (await clearForNewVersion(lyricCache, await getVersion(), localStorage)) {
      wordSyncTried.clear();
      console.info("[latency] lyrics cache cleared for a new app version");
    }
  } catch (error) {
    console.warn("Unable to clear the lyrics cache for a new app version", error);
  }
}

async function renderAppVersion() {
  if (!tauriAvailable) return;

  try {
    const version = await getVersion();
    document.querySelector<HTMLElement>("#app-version")!.textContent =
      `Music Companion · v${version}`;
  } catch (error) {
    console.warn("Unable to read the application version", error);
  }
}

async function initializeMainWindowGeometry() {
  if (!appWindow || isSettingsWindow) return;

  try {
    const stored = localStorage.getItem(MAIN_WINDOW_GEOMETRY_STORAGE_KEY);
    const geometry = stored ? (JSON.parse(stored) as typeof mainWindowGeometry) : null;
    if (isValidMainWindowGeometry(geometry)) {
      mainWindowGeometry = geometry;
      await appWindow.setSize(new PhysicalSize(geometry.width, geometry.height));
      await appWindow.setPosition(new PhysicalPosition(geometry.x, geometry.y));
    }
  } catch {
    localStorage.removeItem(MAIN_WINDOW_GEOMETRY_STORAGE_KEY);
  }

  if (!mainWindowGeometry) {
    const [size, position] = await Promise.all([appWindow.innerSize(), appWindow.outerPosition()]);
    const geometry = { width: size.width, height: size.height, x: position.x, y: position.y };
    if (isValidMainWindowGeometry(geometry) && (geometry.width > 220 || geometry.height > 110)) {
      mainWindowGeometry = geometry;
      localStorage.setItem(MAIN_WINDOW_GEOMETRY_STORAGE_KEY, JSON.stringify(geometry));
    }
  }

  await appWindow.onResized(({ payload }) => {
    if (payload.width < 220 || payload.height < 110) return;
    if (!mainWindowGeometry && payload.width === 220 && payload.height === 110) return;
    const position = mainWindowGeometry ?? {
      width: payload.width,
      height: payload.height,
      x: 0,
      y: 0,
    };
    queueMainWindowGeometrySave({ ...position, width: payload.width, height: payload.height });
  });
  await appWindow.onMoved(({ payload }) => {
    if (payload.x <= -10_000 || payload.y <= -10_000) return;
    const size = mainWindowGeometry ?? { width: 520, height: 720, x: payload.x, y: payload.y };
    queueMainWindowGeometrySave({ ...size, x: payload.x, y: payload.y });
  });
}

function isValidMainWindowGeometry(
  geometry: typeof mainWindowGeometry,
): geometry is NonNullable<typeof mainWindowGeometry> {
  return Boolean(
    geometry &&
    Number.isFinite(geometry.width) &&
    Number.isFinite(geometry.height) &&
    Number.isFinite(geometry.x) &&
    Number.isFinite(geometry.y) &&
    geometry.width >= 220 &&
    geometry.height >= 110 &&
    geometry.x > -10_000 &&
    geometry.y > -10_000,
  );
}

function queueMainWindowGeometrySave(geometry: NonNullable<typeof mainWindowGeometry>) {
  mainWindowGeometry = geometry;
  window.clearTimeout(geometrySaveTimer);
  geometrySaveTimer = window.setTimeout(() => {
    localStorage.setItem(MAIN_WINDOW_GEOMETRY_STORAGE_KEY, JSON.stringify(geometry));
  }, 180);
}

function wireUi() {
  document.querySelectorAll<HTMLElement>("[data-resize-direction]").forEach((handle) => {
    handle.addEventListener("pointerdown", (event) => {
      if (!appWindow || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const direction = handle.dataset.resizeDirection as ResizeDirection;
      void safeWindowAction(() => appWindow.startResizeDragging(direction));
    });
  });

  document.querySelector("#chrome")?.addEventListener("pointerdown", (event) => {
    if (
      appWindow &&
      event instanceof PointerEvent &&
      event.button === 0 &&
      event.target instanceof Element &&
      !event.target.closest("button")
    ) {
      void safeWindowAction(() => appWindow.startDragging());
    }
  });

  document.querySelectorAll("[data-settings-drag]").forEach((region) => {
    region.addEventListener("pointerdown", (event) => {
      if (
        appWindow &&
        event instanceof PointerEvent &&
        event.button === 0 &&
        event.target instanceof Element &&
        !event.target.closest("button")
      ) {
        void safeWindowAction(() => appWindow.startDragging());
      }
    });
  });

  document.querySelector(".settings-tabs")?.addEventListener("click", (event) => {
    const tab = (event.target as Element).closest<HTMLButtonElement>("[data-settings-tab]");
    if (tab) showSettingsTab(tab.dataset.settingsTab!);
  });

  document.querySelector("#lyrics-viewport")?.addEventListener("dblclick", () => {
    openSettings();
  });

  document.querySelector("#lyrics-viewport")?.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openSettings();
  });

  document.querySelector("#lyrics-list")?.addEventListener("click", (event) => {
    const retry = (event.target as Element).closest<HTMLButtonElement>("[data-retry-lyrics]");
    if (!retry) return;
    event.stopPropagation();
    void retryLyricsForCurrentSong();
  });

  document.querySelector("#settings-toggle")?.addEventListener("click", () => {
    openSettings();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-settings-action]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.settingsAction === "close") closeSettings();
      else void safeWindowAction(() => appWindow?.minimize());
    });
  });

  document.querySelector("#minimize")?.addEventListener("click", () => {
    void safeWindowAction(() => appWindow?.minimize());
  });

  document.querySelector("#maximize")?.addEventListener("click", () => {
    void safeWindowAction(() => appWindow?.toggleMaximize());
  });

  document.querySelector("#close")?.addEventListener("click", () => {
    void safeWindowAction(() => appWindow?.hide());
  });

  const compactMenu = document.querySelector<HTMLElement>("#compact-menu");
  const compactMenuToggle = document.querySelector<HTMLButtonElement>("#compact-menu-toggle");
  let compactMenuWindowSize: PhysicalSize | null = null;
  let compactMenuTransition = Promise.resolve();
  let compactMenuRequestedOpen = false;
  const runCompactMenuAction = (action: string) => {
    if (action === "settings") openSettings();
    if (action === "minimize") void safeWindowAction(() => appWindow?.minimize());
    if (action === "maximize") void safeWindowAction(() => appWindow?.toggleMaximize());
    if (action === "hide") void safeWindowAction(() => appWindow?.hide());
    if (action === "close") void safeInvoke("quit_app");
  };
  const expandWindowForCompactMenu = async () => {
    if (!appWindow || !compactMenu || compactMenuWindowSize || (await appWindow.isMaximized())) {
      return;
    }

    const [size, scaleFactor] = await Promise.all([appWindow.innerSize(), appWindow.scaleFactor()]);
    const menuBottom = compactMenu.getBoundingClientRect().bottom;
    const extraHeight = Math.ceil(Math.max(0, menuBottom + 8 - window.innerHeight) * scaleFactor);
    if (extraHeight === 0) return;

    compactMenuWindowSize = size;
    await appWindow.setSize(new PhysicalSize(size.width, size.height + extraHeight));
  };
  const restoreWindowAfterCompactMenu = async () => {
    if (appWindow && compactMenuWindowSize) {
      const size = compactMenuWindowSize;
      await appWindow.setSize(size);
      compactMenuWindowSize = null;
    }
  };
  const applyCompactMenuOpen = async (open: boolean) => {
    if (compactMenu) {
      compactMenu.hidden = !open;
    }
    compactMenuToggle?.setAttribute("aria-expanded", String(open));
    if (open) {
      try {
        await expandWindowForCompactMenu();
      } catch {
        if (compactMenu) compactMenu.hidden = true;
        compactMenuToggle?.setAttribute("aria-expanded", "false");
      }
    } else {
      await restoreWindowAfterCompactMenu();
    }
  };
  const setCompactMenuOpen = (open: boolean) => {
    compactMenuRequestedOpen = open;
    compactMenuTransition = compactMenuTransition
      .catch(() => undefined)
      .then(() => applyCompactMenuOpen(open))
      .catch(() => undefined);
    return compactMenuTransition;
  };
  compactMenuToggle?.addEventListener("click", (event) => {
    event.stopPropagation();
    void setCompactMenuOpen(!compactMenuRequestedOpen);
  });
  compactMenu?.addEventListener("click", async (event) => {
    const action = (event.target as Element).closest<HTMLButtonElement>("[data-action]")?.dataset
      .action;
    if (!action) return;
    await setCompactMenuOpen(false);
    runCompactMenuAction(action);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!(event.target as Element).closest(".window-actions")) void setCompactMenuOpen(false);
  });

  bindRange("opacity", (value) => {
    settings.opacity = value / 100;
    saveSettings();
    applySettings();
  });

  bindRange("blur-intensity", (value) => {
    settings.blurIntensity = value;
    saveSettings();
    applySettings();
  });

  bindRange("font-size", (value) => {
    settings.fontSize = value;
    saveSettings();
    applySettings();
    renderLyrics();
  });

  // Shown as a percentage of the default spacing, which is stored as 0.5em.
  bindRange("line-spacing", (value) => {
    settings.lineSpacing = value / 200;
    saveSettings();
    applySettings();
  });

  document
    .querySelector<HTMLInputElement>("#accent-dynamic")
    ?.addEventListener("change", (event) => {
      settings.accentMode = (event.currentTarget as HTMLInputElement).checked
        ? "dynamic"
        : "manual";
      saveSettings();
      applySettings();
      renderSettings();
      void syncSettingsAccent();
    });

  document.querySelector(".candies")?.addEventListener("click", (event) => {
    const color = (event.target as Element).closest<HTMLButtonElement>("[data-accent-preset]")
      ?.dataset.accentPreset;
    if (color) setManualAccent(color);
  });

  const wheel = document.querySelector<HTMLElement>("#accent-wheel .wheel");
  const pickFromWheel = (event: PointerEvent) => {
    const bounds = wheel!.getBoundingClientRect();
    const radius = bounds.width / 2;
    const dx = event.clientX - bounds.left - radius;
    const dy = event.clientY - bounds.top - radius;
    const hue = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
    const saturation = Math.min(1, Math.hypot(dx, dy) / radius) * WHEEL_MAX_SATURATION;
    setManualAccent(hsvToHex(hue, saturation, 1));
  };
  wheel?.addEventListener("pointerdown", (event) => {
    wheel.setPointerCapture(event.pointerId);
    pickFromWheel(event);
  });
  wheel?.addEventListener("pointermove", (event) => {
    if (wheel.hasPointerCapture(event.pointerId)) pickFromWheel(event);
  });

  document.querySelector("#backdrop-material")?.addEventListener("click", (event) => {
    const material = (event.target as Element).closest<HTMLButtonElement>(
      "[data-backdrop-material]",
    )?.dataset.backdropMaterial;
    if (!material) return;
    // Windows offers only Acrylic; ignore any legacy Mica control.
    if (PLATFORM === "windows") return;
    settings.backdropMaterial = material === "acrylic" ? "acrylic" : "mica";
    saveSettings();
    applySettings();
    renderSettings();
  });

  document
    .querySelector<HTMLInputElement>("#accent-color-hex")
    ?.addEventListener("change", (event) => {
      const input = event.currentTarget as HTMLInputElement;
      if (isHexColor(input.value)) setManualAccent(input.value);
      else renderSettings();
    });

  document.querySelector("#lyrics-script")?.addEventListener("click", (event) => {
    const script = (event.target as Element).closest<HTMLButtonElement>("[data-lyrics-script]")
      ?.dataset.lyricsScript;
    if (!script) return;
    if (script !== "original" && script !== "romanized" && script !== "both") return;
    settings.lyricsScript = script;
    saveSettings();
    applyLyrics(currentLyricsResult);
    renderLyrics();
    renderSettings();
  });

  document
    .querySelector<HTMLInputElement>("#show-translation")
    ?.addEventListener("change", (event) => {
      settings.showTranslation = (event.currentTarget as HTMLInputElement).checked;
      saveSettings();
      invalidateLyricsRender();
      renderLyrics();
    });

  document.querySelector<HTMLInputElement>("#word-sync")?.addEventListener("change", (event) => {
    settings.wordSync = (event.currentTarget as HTMLInputElement).checked;
    saveSettings();
    syncCurrentSongWords();
  });

  document
    .querySelector<HTMLInputElement>("#start-login")
    ?.addEventListener("change", async (event) => {
      const input = event.currentTarget as HTMLInputElement;
      settings.startAtLogin = input.checked;
      saveSettings();
      if (!tauriAvailable) return;
      try {
        await invoke("set_start_at_login", { enabled: settings.startAtLogin });
      } catch (error) {
        console.error("Unable to change start at login", error);
        settings.startAtLogin = !input.checked;
        input.checked = settings.startAtLogin;
        saveSettings();
        showToast(t("Could not change start at login"), undefined, "error");
      }
    });

  document
    .querySelector<HTMLInputElement>("#start-minimized")
    ?.addEventListener("change", (event) => {
      settings.startMinimized = (event.currentTarget as HTMLInputElement).checked;
      saveSettings();
    });

  document.querySelector("#clear-lyrics-cache")?.addEventListener("click", () => {
    clearLyricsCache();
    renderSettings();
    showToast(t("Lyrics cache cleared"), t("Saved lyrics were removed from this device."));
    if (tauriAvailable) {
      void emit("lyrics-cache-cleared");
    }
  });
  document.querySelector("#language")?.addEventListener("click", async (event) => {
    const language = (event.target as Element).closest<HTMLButtonElement>("[data-language]")
      ?.dataset.language;
    if ((language !== "en" && language !== "it") || language === settings.language) return;
    settings.language = language;
    saveSettings();
    // The interface is drawn once, in the language it starts in; the other window is told to start again too.
    if (tauriAvailable) await emit("settings-updated", settings);
    window.location.reload();
  });
  document.querySelector("#send-feedback")?.addEventListener("click", () => {
    if (tauriAvailable && isSettingsWindow) {
      // The overlay window knows the song, so it makes the report.
      void emit("feedback-requested");
    } else {
      void sendFeedback();
    }
  });
  wireHotkeyInputs();
}

/** Opens a new GitHub issue that already says which song it is about and what the app found. */
async function sendFeedback() {
  try {
    const mode = lyricsMode;
    const report: FeedbackReport = {
      appVersion: tauriAvailable ? await getVersion() : "dev",
      platform: osName,
      language: settings.language === "it" ? "Italian" : "English",
      lyricsScript: settings.lyricsScript,
      wordSync: settings.wordSync,
      song: currentMedia.hasSession
        ? {
            title: currentMedia.title,
            artist: currentMedia.artist,
            album: currentMedia.album,
            durationMs: currentMedia.durationMs,
            player: currentMedia.sourceApp,
          }
        : null,
      lyricsMode: currentMedia.hasSession ? mode : "missing",
      lyrics: currentLyricsResult
        ? {
            trackName: currentLyricsResult.trackName,
            artistName: currentLyricsResult.artistName,
            albumName: currentLyricsResult.albumName,
            wordTimed: currentLyricsResult.wordTimed,
            source: currentLyricsResult.source,
            lines: currentLyricsResult.lines.length,
          }
        : null,
    };
    await invoke("open_feedback_issue", { url: buildFeedbackIssue(report).url });
    announceFeedback(true);
  } catch (error) {
    console.error("Unable to open the feedback report", error);
    announceFeedback(false);
  }
}

function announceFeedback(opened: boolean) {
  if (opened) showToast(t("Feedback ready on GitHub"), t("Check it and press Submit."));
  else showToast(t("Could not open GitHub"), undefined, "error");
  // The settings window asked for it, and the person is looking at that window.
  if (tauriAvailable && !isSettingsWindow) void emit("feedback-result", { opened });
}

function showToast(
  title: string,
  description?: string,
  variant: "success" | "error" | "note" = "success",
) {
  const region = document.querySelector<HTMLDivElement>("#toast-region");
  if (!region) return;

  const toast = document.createElement("div");
  toast.className = `toast toast-${variant} toast-visible`;
  toast.setAttribute("role", "status");
  toast.innerHTML = `
    ${toastIcon(variant)}
    <div class="toast-content">
      <p class="toast-title"></p>
      ${description ? '<p class="toast-description"></p>' : ""}
    </div>`;
  toast.querySelector<HTMLElement>(".toast-title")!.textContent = title;
  const descriptionElement = toast.querySelector<HTMLElement>(".toast-description");
  if (descriptionElement) descriptionElement.textContent = description ?? "";
  region.append(toast);
  updateToastStack(region);
  window.setTimeout(() => {
    toast.classList.add("toast-exiting");
    updateToastStack(region);
    const removeToast = () => {
      toast.remove();
      updateToastStack(region);
    };
    toast.addEventListener("transitionend", removeToast, { once: true });
    window.setTimeout(removeToast, 250);
  }, 3_000);
}

function announceHotkeyResult(songChanged: boolean, wasPlaying: boolean) {
  const now = Date.now();
  pendingHotkeyToasts = pendingHotkeyToasts.filter((pending) => pending.until >= now);
  const playbackChanged = currentMedia.isPlaying !== wasPlaying;
  const index = pendingHotkeyToasts.findIndex((pending) =>
    pending.action === "play/pause" ? playbackChanged : songChanged,
  );
  if (index === -1) return;
  const [pending] = pendingHotkeyToasts.splice(index, 1);
  if (pending.action === "play/pause") {
    showToast(currentMedia.isPlaying ? t("Playing") : t("Paused"));
  } else {
    const { title, artist } = currentMedia;
    showToast(artist ? `${title} · ${artist}` : title, undefined, "note");
  }
}

function updateToastStack(region: HTMLElement) {
  const toasts = [...region.querySelectorAll<HTMLElement>(".toast:not(.toast-exiting)")].reverse();
  toasts.forEach((toast, index) => {
    toast.style.setProperty("--toast-offset", `${index * -7}px`);
    toast.style.setProperty("--toast-scale", String(Math.max(0.9, 1 - index * 0.035)));
    toast.style.setProperty("--toast-opacity", index < 3 ? "1" : "0");
    toast.style.zIndex = String(toasts.length - index);
  });
}

function wireHotkeyInputs() {
  document.querySelectorAll<HTMLElement>("[data-hotkey-action]").forEach((row) => {
    const action = row.dataset.hotkeyAction as HotkeyAction;
    const input = row.querySelector<HTMLButtonElement>(".hotkey-input")!;
    let pending: string | null = null;
    input.addEventListener("focus", () => {
      pending = null;
      input.classList.add("recording");
      input.textContent = t("Press keys…");
      void safeInvoke("set_hotkey_recording", { recording: true });
    });
    input.addEventListener("keydown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        pending = null;
        input.blur();
        return;
      }
      if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
      pending = keyboardEventToAccelerator(event);
      input.innerHTML = keycaps(pending);
    });
    input.addEventListener("keyup", async (event) => {
      event.preventDefault();
      const accelerator = pending;
      pending = null;
      if (accelerator) await setHotkey(action, accelerator);
      input.blur();
    });
    input.addEventListener("blur", async () => {
      const accelerator = pending;
      pending = null;
      if (accelerator) await setHotkey(action, accelerator);
      input.classList.remove("recording");
      await safeInvoke("set_hotkey_recording", { recording: false });
      renderHotkeyStatuses();
    });
    row.querySelector<HTMLButtonElement>(".hotkey-reset")?.addEventListener("click", (event) => {
      event.stopPropagation();
      void setHotkey(action, DEFAULT_HOTKEYS[action]);
    });
  });
}

async function setHotkey(action: HotkeyAction, accelerator: string, retryFailed = true) {
  if (!tauriAvailable) {
    settings.hotkeys[action] = accelerator;
    saveSettings();
    renderHotkeyStatuses();
    return;
  }

  try {
    const status = await invoke<HotkeyStatus>("register_hotkey", { action, accelerator });
    if (status.registered) {
      settings.hotkeys[action] = accelerator;
      saveSettings();
      hotkeyStatuses = [...hotkeyStatuses.filter((item) => item.action !== action), status];
    } else if (retryFailed) {
      const conflictingAction =
        status.conflictAction ??
        hotkeyStatuses.find(
          (item) =>
            item.action !== action && item.registered && item.accelerator === status.accelerator,
        )?.action;
      if (conflictingAction && conflictingAction in HOTKEY_ACTION_LABELS) {
        showToast(
          t("Already used by {action}", {
            action: t(HOTKEY_ACTION_LABELS[conflictingAction as HotkeyAction]),
          }),
          undefined,
          "error",
        );
      } else {
        showToast(t("Shortcut unavailable"), t("Another application may be using it."), "error");
      }
    }
  } catch (error) {
    console.error("Unable to register global hotkey", error);
    if (retryFailed) {
      showToast(t("Shortcut unavailable"), t("The shortcut could not be updated."), "error");
    }
  }
  renderHotkeyStatuses();
  if (tauriAvailable && retryFailed) {
    await safeInvoke("retry_failed_hotkeys");
  }
}

async function applySavedHotkeys() {
  if (!tauriAvailable || isSettingsWindow) return;
  for (const action of Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]) {
    await setHotkey(action, settings.hotkeys[action], false);
  }
  await safeInvoke("retry_failed_hotkeys");
}

function wireWindowEvents() {
  if (!tauriAvailable) {
    return;
  }
  if (isSettingsWindow) {
    void listen("settings-window-opened", () => {
      settings = loadSettings();
      applySettings();
      renderSettings();
      void syncSettingsAccent();
      void loadHotkeyStatuses();
    });
    void listen("media-state-changed", async () => {
      // The hidden settings window hears every event too, and each would read the session.
      if (await appWindow?.isVisible().catch(() => false)) void syncSettingsAccent();
    });
    void listen("hotkey-statuses-changed", () => void loadHotkeyStatuses());
    return;
  }

  void listen("overlay-unlocked", () => {
    settings.clickThrough = false;
    saveSettings();
    applySettings();
    renderChrome();
  });
  void listen("toggle-overlay-lock", toggleOverlayLock);
  void listen("media-state-changed", () => {
    mediaEventSequence += 1;
    void pollMedia("media-event");
  });
  void listen<string>("media-hotkey", (event) => {
    pendingHotkeyToasts.push({
      action: event.payload,
      until: Date.now() + HOTKEY_TOAST_WINDOW_MS,
    });
  });
  void listen("lyrics-cache-cleared", () => {
    clearLyricsCache();
  });
  if (isSettingsWindow) {
    void listen<{ opened: boolean }>("feedback-result", (event) => {
      if (event.payload.opened) {
        showToast(t("Feedback ready on GitHub"), t("Check it and press Submit."));
      } else {
        showToast(t("Could not open GitHub"), undefined, "error");
      }
    });
  } else {
    void listen("feedback-requested", () => void sendFeedback());
  }
  void listen<SettingsState>("settings-updated", () => {
    // A slider drag sends one event per step; only what changes the lyrics themselves
    // rebuilds them, and a rebuild restarts the highlight.
    const previous = settings;
    settings = loadSettings();
    if (previous.language !== settings.language) {
      window.location.reload();
      return;
    }
    applySettings();
    renderSettings();
    if (
      previous.lyricsScript !== settings.lyricsScript ||
      previous.showTranslation !== settings.showTranslation
    ) {
      applyLyrics(currentLyricsResult);
      renderLyrics();
    }
    if (previous.wordSync !== settings.wordSync) syncCurrentSongWords();
  });
}

async function loadHotkeyStatuses() {
  if (!tauriAvailable) return;
  try {
    hotkeyStatuses = await invoke<HotkeyStatus[]>("get_hotkey_statuses");
    renderHotkeyStatuses();
  } catch (error) {
    console.error("Unable to load global hotkey statuses", error);
  }
}

function renderHotkeyStatuses() {
  document.querySelectorAll<HTMLElement>("[data-hotkey-action]").forEach((element) => {
    const status = hotkeyStatuses.find((item) => item.action === element.dataset.hotkeyAction);
    const action = element.dataset.hotkeyAction as HotkeyAction;
    const accelerator = settings.hotkeys[action];
    const input = element.querySelector<HTMLButtonElement>(".hotkey-input");
    if (input && !input.classList.contains("recording")) input.innerHTML = keycaps(accelerator);
    element.querySelector<HTMLButtonElement>(".hotkey-reset")!.hidden =
      accelerator === DEFAULT_HOTKEYS[action];
    element.querySelector(".hotkey-warning")?.remove();
    if (!status || status.registered) return;
    const warning = document.createElement("span");
    warning.className = "hotkey-warning";
    warning.title = t("This shortcut could not be registered: {reason}", {
      reason: status.error ?? t("already in use"),
    });
    warning.setAttribute("aria-label", warning.title);
    warning.innerHTML = icons.exclamationTriangle;
    element.querySelector(".hotkey-value")!.prepend(warning);
  });
}

function openSettings() {
  if (tauriAvailable && !isSettingsWindow) {
    void safeInvoke("show_settings_window");
    return;
  }
  settingsOpen = true;
  renderSettings();
}

function closeSettings() {
  void safeInvoke("set_hotkey_recording", { recording: false });
  if (isSettingsWindow && appWindow) {
    void safeWindowAction(() => appWindow.hide());
    return;
  }
  settingsOpen = false;
  renderSettings();
}

function toggleOverlayLock() {
  settings.clickThrough = !settings.clickThrough;
  saveSettings();
  applySettings();
  renderChrome();
  const shortcut = formatAccelerator(settings.hotkeys.pinned)
    .split(" + ")
    .join(PLATFORM === "macos" ? "" : "+");
  showToast(
    settings.clickThrough ? t("Pinned · {shortcut} to unpin", { shortcut }) : t("Unpinned"),
  );
}

function bindRange(id: string, onChange: (value: number) => void) {
  document.querySelector<HTMLInputElement>(`#${id}`)?.addEventListener("input", (event) => {
    onChange(Number((event.currentTarget as HTMLInputElement).value));
  });
}

async function syncStartAtLogin() {
  if (!tauriAvailable) {
    return;
  }

  try {
    settings.startAtLogin = await invoke<boolean>("get_start_at_login");
    saveSettings();
    renderSettings();
  } catch {
    renderSettings();
  }
}

function schedulePolling() {
  window.clearInterval(pollTimer);
  window.requestAnimationFrame(() => {
    window.setTimeout(() => {
      void pollMedia("startup");
      pollTimer = window.setInterval(() => void pollMedia("fallback-poll"), POLLING_INTERVAL_MS);
    }, 0);
  });
}

async function pollMedia(reason = "manual") {
  if (pollInFlight) {
    pollQueued = true;
    return;
  }

  pollInFlight = true;
  const mediaSequenceAtRequestStart = mediaEventSequence;
  try {
    if (!tauriAvailable) {
      renderChrome();
      applyGradient();
      return;
    }

    const startedAt = performance.now();
    const nextMedia = await invoke<MediaState>("get_media_state");
    const sampledAtMs = performance.now();
    const requestDurationMs = sampledAtMs - startedAt;
    // A playback event received while this request was in flight can mean the
    // response describes the instant before a pause. Wait for the queued poll
    // instead of briefly rewinding the lyric clock with that stale sample.
    if (nextMedia.isPlaying && mediaSequenceAtRequestStart !== mediaEventSequence) {
      logSync("ignored stale playing sample", {
        reason,
        requestDurationMs: Math.round(requestDurationMs),
        requestSequence: mediaSequenceAtRequestStart,
        currentSequence: mediaEventSequence,
        positionMs: nextMedia.positionMs,
      });
      pollQueued = true;
      return;
    }
    const nextVariant = playbackVariant(nextMedia);
    const startsNewVariant = startsNewPlaybackVariant(currentPlaybackVariant, nextVariant);
    const sameSong = isSameSong(currentPlaybackVariant, nextVariant);
    if (shouldDeferResume(nextMedia, sameSong, reason, requestDurationMs)) {
      return;
    }
    syncMediaClock(nextMedia, sameSong, sampledAtMs, reason, requestDurationMs);
    const wasPlaying = currentMedia.isPlaying;
    currentMedia = nextMedia;
    announceHotkeyResult(!!nextVariant && !sameSong, wasPlaying);

    if (nextVariant && startsNewVariant) {
      window.clearTimeout(lyricsErrorRetryTimer);
      lyricsRetryBudget.reset();
      currentPlaybackVariant = nextVariant;
      currentTrackKey = variantToken(nextVariant);
      wordPositionMs = 0;
      lyricsRequestId += 1;
      void safeInvoke("cancel_lyrics_requests", { requestId: lyricsRequestId });
      void loadLyrics(currentMedia, nextVariant);
    }

    if (!nextVariant) {
      currentPlaybackVariant = null;
      currentTrackKey = "";
      lyricsLines = [];
      lyricsMode = "missing";
      invalidateLyricsRender();
    }

    renderChrome();
    renderLyrics();
    applyGradient();
    if (currentMedia.isPlaying || syncIdleTimer) {
      ensureSyncLoop();
    }
  } catch (error) {
    console.warn("[media] unable to read the media session", error);
  } finally {
    pollInFlight = false;
    if (pollQueued) {
      pollQueued = false;
      void pollMedia("queued-media-event");
    }
  }
}

async function loadLyrics(media: MediaState, expectedVariant: PlaybackVariant) {
  const expectedTrackKey = variantToken(expectedVariant);
  if (!media.hasSession || !media.title) {
    if (currentTrackKey === expectedTrackKey) {
      lyricsLines = [];
      lyricsMode = "missing";
    }
    return;
  }

  const localNotice = getLocalLyricsNotice(media.title);
  if (localNotice === "Instrumental") {
    if (currentTrackKey === expectedTrackKey) {
      lyricsLines = [];
      lyricsMode = "instrumental";
      lyricsNotice = localNotice;
      invalidateLyricsRender();
      renderLyrics();
    }
    return;
  }

  lyricsNotice = "";
  renderWordSyncStatus();
  const lyricsMetadata = normalizeLyricsMetadata(media);
  const startedAt = performance.now();
  const loaded = await loadLyricsResult(
    lyricsLoaderDeps,
    {
      variant: expectedVariant,
      title: lyricsMetadata.title,
      artist: lyricsMetadata.artist,
      durationMs: media.durationMs,
    },
    { track: () => currentTrackKey === expectedTrackKey, request: () => lyricsRequestId },
    () => {
      lyricsLines = [];
      lyricsMode = "searching";
      invalidateLyricsRender();
      renderLyrics();
    },
  );
  if (loaded.status === "stale") return;
  if (loaded.status === "failed") {
    lyricsLines = [];
    lyricsMode = "error";
    invalidateLyricsRender();
    renderLyrics();
    scheduleLyricsErrorRetry(expectedTrackKey);
    return;
  }

  console.info(
    loaded.status === "cached" ? "[latency] lyrics cache hit" : "[latency] lyrics ready",
    {
      key: expectedTrackKey,
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      found: Boolean(loaded.result),
    },
  );
  if (loaded.status === "fetched") {
    window.clearTimeout(lyricsErrorRetryTimer);
    lyricsRetryBudget.reset();
  }
  applyLyrics(loaded.result, localNotice);
  // A paused song has no sync loop to draw them, so they would wait for the next poll.
  renderLyrics();
  scheduleWordSync(media, expectedVariant, loaded.result);
}

/**
 * Looks the current song up again after a transient failure, forgetting the
 * cached miss first so the retry reaches lrc.red instead of reusing it.
 */
async function retryLyricsForCurrentSong(resetBudget = true) {
  if (!currentPlaybackVariant || isSettingsWindow) return;
  const variant = currentPlaybackVariant;
  const trackKey = variantToken(variant);
  window.clearTimeout(lyricsErrorRetryTimer);
  // User-initiated retries get a fresh automatic budget; timer retries consume it.
  if (resetBudget) lyricsRetryBudget.reset();
  wordSyncTried.delete(trackKey);
  await lyricCache.forget(variant);
  if (currentPlaybackVariant !== variant || variantToken(variant) !== currentTrackKey) return;
  lyricsRequestId += 1;
  void safeInvoke("cancel_lyrics_requests", { requestId: lyricsRequestId });
  await loadLyrics(currentMedia, variant);
}

function scheduleLyricsErrorRetry(trackKey: string) {
  window.clearTimeout(lyricsErrorRetryTimer);
  const delayMs = lyricsRetryBudget.next();
  if (delayMs === null) return;
  lyricsErrorRetryTimer = window.setTimeout(() => {
    if (currentTrackKey !== trackKey || lyricsMode !== "error") return;
    if (!currentPlaybackVariant || variantToken(currentPlaybackVariant) !== trackKey) return;
    void retryLyricsForCurrentSong(false);
  }, delayMs);
}

/** Starts word timing for the song on screen, once its lyrics are in. */
function syncCurrentSongWords() {
  if (!currentPlaybackVariant || lyricsMode === "searching") return;
  scheduleWordSync(currentMedia, currentPlaybackVariant, currentLyricsResult);
}

/**
 * Asks lrc.red to time every word of a song whose lyrics are not word-timed,
 * when the setting is on and the song has not been tried before.
 */
function scheduleWordSync(
  media: MediaState,
  variant: PlaybackVariant,
  result: LyricsResult | null,
) {
  if (!tauriAvailable || isSettingsWindow || !settings.wordSync) return;
  if (result?.wordTimed) return;
  // A title marked as a remix, live cut or cover has no lyrics to time.
  if (!result && getLocalLyricsNotice(media.title)) return;
  const trackKey = variantToken(variant);
  if (wordSyncTried.has(trackKey)) return;
  wordSyncTried.add(trackKey);
  wordSyncQueue = wordSyncQueue.then(() => syncWords(media, variant, trackKey));
}

async function syncWords(media: MediaState, variant: PlaybackVariant, trackKey: string) {
  // Waiting in the queue may have outlasted the song or the setting.
  if (currentTrackKey !== trackKey || !settings.wordSync) {
    wordSyncTried.delete(trackKey);
    return;
  }
  if (await lyricCache.wordSyncAttempted(variant)) return;

  wordSyncingTrackKey = trackKey;
  renderWordSyncStatus();
  try {
    const metadata = normalizeLyricsMetadata(media);
    const startedAt = performance.now();
    const synced = await requestWordTiming(lyricsLoaderDeps, {
      variant,
      title: metadata.title,
      artist: metadata.artist,
      durationMs: media.durationMs,
    });
    console.info("[latency] word sync", {
      key: trackKey,
      durationMs: Math.round(performance.now() - startedAt),
      timed: Boolean(synced),
    });
    if (synced && currentTrackKey === trackKey) {
      applyLyrics(synced, getLocalLyricsNotice(media.title));
      renderLyrics();
    }
  } catch (error) {
    console.warn("[lyrics] word sync failed", error);
  } finally {
    wordSyncingTrackKey = "";
    renderWordSyncStatus();
  }
}

function renderWordSyncStatus() {
  const status = document.querySelector<HTMLElement>("#word-sync-status");
  if (status) status.hidden = wordSyncingTrackKey === "" || wordSyncingTrackKey !== currentTrackKey;
}

function applyLyrics(result: LyricsResult | null, fallbackNotice: string | null = null) {
  currentLyricsResult = result;
  const display = selectLyricsDisplay(
    result,
    currentMedia.title,
    effectiveLyricsScript(),
    fallbackNotice,
  );
  lyricsLines = display.lines;
  // A replacement (cache hit, fetch, word sync) re-times the lines, so the old
  // highlight is stale: clear it so the next tick follows the position
  // directly instead of holding a line that has moved.
  activeLineIndex = -1;
  wordPositionMs = 0;
  lyricsMode = display.mode;
  lyricsNotice = display.notice;
  invalidateLyricsRender();
  renderLyricsScript();
}

function updateActiveLine(positionMs = getSyncedPositionMs()) {
  if (lyricsLines.length === 0) {
    activeLineIndex = -1;
    return;
  }

  activeLineIndex = resolveActiveLineIndex(
    lyricsLines,
    positionMs,
    activeLineIndex,
    currentMedia.isPlaying,
  );
}

function getSyncedPositionMs() {
  if (!tauriAvailable) {
    const duration = currentMedia.durationMs ?? 180_000;
    const elapsed = performance.now() - demoStartedAtMs;
    return (demoState.positionMs + elapsed + duration) % duration;
  }

  return playbackClock.syncedPosition(currentMedia, performance.now());
}

function syncMediaClock(
  media: MediaState,
  sameSong: boolean,
  sampledAtMs: number,
  reason: string,
  requestDurationMs: number,
) {
  if (!media.hasSession && currentMedia.hasSession) {
    logSync("media session cleared", {
      reason,
      requestDurationMs: Math.round(requestDurationMs),
    });
  }

  const wasPlaying = sameSong && currentMedia.isPlaying;
  const playbackChanged = currentMedia.isPlaying !== media.isPlaying;
  const previousPausedPosition = playbackClock.pausedPosition();
  const update = playbackClock.apply(
    currentMedia,
    media,
    sameSong,
    sampledAtMs,
    reason !== "fallback-poll",
  );

  if (media.isPlaying || !sameSong) {
    if (media.isPlaying && update.usedLivePosition) {
      logSync("ignored discontinuous fallback sample", {
        reason,
        requestDurationMs: Math.round(requestDurationMs),
        reportedPositionMs: formatSyncTimestamp(media.positionMs),
        livePositionMs: formatSyncTimestamp(Math.round(update.selectedPositionMs)),
        differenceMs: Math.round(media.positionMs - update.selectedPositionMs),
      });
      // A restart or a seek that the player did not announce is believed once a second
      // sample agrees, so ask for it now rather than at the next poll. It must stay a
      // fallback poll: an authoritative one would also believe a stale position.
      window.clearTimeout(discontinuityConfirmationTimer);
      discontinuityConfirmationTimer = window.setTimeout(() => {
        void pollMedia("fallback-poll");
      }, DISCONTINUITY_CONFIRMATION_DELAY_MS);
    } else if (!sameSong || playbackChanged) {
      logSync("media state applied", {
        reason,
        requestDurationMs: Math.round(requestDurationMs),
        track: `${media.artist} — ${media.title}`,
        previousStatus: currentMedia.status,
        status: media.status,
        positionMs: media.positionMs,
        playbackRate: media.playbackRate,
      });
    }
    return;
  }

  if (wasPlaying || previousPausedPosition !== update.selectedPositionMs) {
    logSync("pause position reconciled", {
      reason,
      requestDurationMs: Math.round(requestDurationMs),
      track: `${media.artist} — ${media.title}`,
      status: media.status,
      reportedPositionMs: formatSyncTimestamp(media.positionMs),
      livePositionMs: formatSyncTimestamp(
        update.livePositionMs === null ? null : Math.round(update.livePositionMs),
      ),
      differenceMs:
        update.livePositionMs === null
          ? null
          : Math.round(media.positionMs - update.livePositionMs),
      selectedPositionMs: formatSyncTimestamp(Math.round(update.selectedPositionMs)),
      usedLivePosition: update.usedLivePosition,
      toleranceMs: PAUSE_POSITION_TOLERANCE_MS,
    });
  }
}

function shouldDeferResume(
  media: MediaState,
  sameSong: boolean,
  reason: string,
  requestDurationMs: number,
) {
  const deferred = playbackClock.shouldDeferResume(currentMedia, media, sameSong);
  window.clearTimeout(resumeConfirmationTimer);
  if (!deferred) return false;

  logSync("deferred unconfirmed resume", {
    reason,
    requestDurationMs: Math.round(requestDurationMs),
    candidatePositionMs: media.positionMs,
    pausedPositionMs: playbackClock.pausedPosition(),
  });
  resumeConfirmationTimer = window.setTimeout(() => {
    void pollMedia("resume-confirmation");
  }, RESUME_CONFIRMATION_DELAY_MS);
  return true;
}

function renderAll() {
  renderChrome();
  renderLyrics();
  renderSettings();
  applyGradient();
}

function renderChrome() {
  const nextChromeKey = [currentMedia.hasSession, currentMedia.title, currentMedia.artist].join(
    "|",
  );
  if (nextChromeKey === renderedChromeKey) {
    return;
  }

  renderedChromeKey = nextChromeKey;
  const title = document.querySelector("#title")!;
  const artist = document.querySelector("#artist")!;
  const displayMetadata = currentMedia.hasSession ? normalizeDisplayMetadata(currentMedia) : null;

  const titleText = currentMedia.hasSession
    ? displayMetadata?.title || t("Unknown track")
    : t("No media session");
  const artistText = currentMedia.hasSession
    ? displayMetadata?.artist || t("Unknown artist")
    : t("Play something");
  title.textContent = titleText;
  title.setAttribute("title", titleText);
  artist.textContent = artistText;
  artist.setAttribute("title", artistText);
}

function renderLyrics() {
  const list = document.querySelector<HTMLDivElement>("#lyrics-list")!;
  const nextRenderKey = getLyricsRenderKey();

  if (nextRenderKey === renderedLyricsKey) {
    return;
  }

  renderedLyricsKey = nextRenderKey;
  lastScrolledLineIndex = -1;

  if (!currentMedia.hasSession) {
    list.innerHTML = `<p class="empty-state">${t("Play something in a media app.")}</p>`;
    return;
  }

  if (lyricsMode === "searching") {
    list.innerHTML = `
      <p class="empty-state lyrics-searching" aria-label="${t("Searching for lyrics")}">
        <span>${t("Searching for lyrics")}</span><span class="searching-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      </p>`;
    return;
  }

  if (lyricsMode === "error") {
    const state = lyricsEmptyState("error");
    list.innerHTML = `<p class="empty-state"><span>${escapeHtml(t(state.title))}</span><button type="button" class="empty-retry" data-retry-lyrics>${t("Try again")}</button></p>`;
    return;
  }

  if (lyricsMode === "instrumental" || lyricsMode === "excluded") {
    list.innerHTML = `<p class="empty-state">${escapeHtml(t(lyricsNotice || "Instrumental"))}</p>`;
    return;
  }

  if (lyricsMode === "missing" || lyricsLines.length === 0) {
    const state = lyricsEmptyState("missing");
    list.innerHTML = `<p class="empty-state">${escapeHtml(t(state.title))}</p>`;
    return;
  }

  const duet = lyricsLines.some((line) => line.voice > 0);
  list.innerHTML = lyricsLines
    .map((line, index) => {
      const distance = Math.abs(index - activeLineIndex);
      const className = [
        "lyric-line",
        line.segments ? "word-synced" : "",
        duet ? (line.voice > 0 ? "voice-second" : "voice-lead") : "",
        index === activeLineIndex ? "active" : "",
        distance > 4 ? "far" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const background = line.background
        ? `<span class="lyric-background">${renderWords(line.background)}</span>`
        : "";
      const translation =
        translationVisible() && line.translation
          ? `<span class="lyric-translation">${escapeHtml(line.translation)}</span>`
          : "";
      const romanization = line.romanization
        ? `<span class="lyric-romanization">${escapeHtml(line.romanization)}</span>`
        : "";
      return `<p class="${className}" data-line-index="${index}"><span class="lyric-main">${
        line.segments ? renderWords(line.segments) : escapeHtml(line.text)
      }</span>${romanization}${background}${translation}</p>`;
    })
    .join("");

  updateSyncFrame();
  if (currentMedia.isPlaying) ensureSyncLoop();
}

function renderWords(segments: LyricSegment[]) {
  return segments
    .map((segment) => {
      if (!segment.reading) return `<span class="lyric-word">${escapeHtml(segment.text)}</span>`;
      // The spacing stays outside the ruby so it does not widen the word.
      const word = segment.text.trimEnd();
      return `<span class="lyric-word"><ruby>${escapeHtml(word)}<rt>${escapeHtml(segment.reading)}</rt></ruby>${escapeHtml(segment.text.slice(word.length))}</span>`;
    })
    .join("");
}

function startSyncLoop() {
  window.cancelAnimationFrame(animationFrame);
  window.clearTimeout(syncIdleTimer);
  syncIdleTimer = 0;
  const tick = () => {
    animationFrame = 0;
    const positionMs = updateSyncFrame();
    // Keep the clock hot while audio is moving; stop burning frames when paused.
    if (!tauriAvailable || currentMedia.isPlaying) {
      const delayMs = syncIdleDelay(
        lyricsLines,
        activeLineIndex,
        positionMs,
        currentMedia.playbackRate,
      );
      if (delayMs > 0) syncIdleTimer = window.setTimeout(startSyncLoop, delayMs);
      else animationFrame = window.requestAnimationFrame(tick);
    }
  };
  animationFrame = window.requestAnimationFrame(tick);
}

function ensureSyncLoop() {
  if (animationFrame) return;
  startSyncLoop();
}

function updateSyncFrame() {
  const previousActiveLineIndex = activeLineIndex;
  const positionMs = getSyncedPositionMs();
  updateActiveLine(positionMs);
  if (activeLineIndex !== previousActiveLineIndex) {
    const previousLine = lyricsLines[previousActiveLineIndex];
    const activeLine = lyricsLines[activeLineIndex];
    const activeTimestampMs = activeLine?.timeMs ?? null;
    logSync("lyric line changed", {
      previousIndex: previousActiveLineIndex,
      previousTimestampMs: formatSyncTimestamp(previousLine?.timeMs ?? null),
      nextIndex: activeLineIndex,
      nextTimestampMs: formatSyncTimestamp(activeTimestampMs),
      positionMs: formatSyncTimestamp(positionMs),
      timestampDeltaMs:
        activeTimestampMs === null ? null : Math.round(positionMs - activeTimestampMs),
      isPlaying: currentMedia.isPlaying,
      mediaStatus: currentMedia.status,
      playbackRate: currentMedia.playbackRate,
    });
  }
  if (activeLineIndex !== previousActiveLineIndex || lastScrolledLineIndex === -1) {
    updateLyricDom();
  }
  wordPositionMs = resolveWordPosition(positionMs, wordPositionMs, currentMedia.isPlaying);
  updateWordProgress(wordPositionMs);
  return positionMs;
}

/** Fills each word of the active line left to right as its timing plays out. */
function updateWordProgress(positionMs: number) {
  const line = lyricsLines[activeLineIndex];
  if (!line?.segments) return;
  const segments = [...line.segments, ...(line.background ?? [])];
  if (segments.length !== activeWordElements.length) return;
  segments.forEach((segment, index) => {
    const span = segment.endMs - segment.startMs;
    const raw =
      span > 0 ? (positionMs - segment.startMs) / span : positionMs >= segment.startMs ? 1 : 0;
    // Steps of 0.5% are invisible and spare a style write on most frames.
    const progress = Math.round(Math.min(1, Math.max(0, raw)) * 200) / 200;
    if (progress === activeWordProgress[index]) return;
    activeWordProgress[index] = progress;
    activeWordElements[index].style.setProperty("--word-progress", String(progress));
  });
}

function formatSyncTimestamp(timestampMs: number | null) {
  if (timestampMs === null) {
    return null;
  }

  const normalizedTimestampMs = Math.max(0, Math.floor(timestampMs));
  const totalSeconds = Math.floor(normalizedTimestampMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const milliseconds = normalizedTimestampMs % 1000;
  return `${minutes}:${seconds.toString().padStart(2, "0")}:${milliseconds
    .toString()
    .padStart(3, "0")}`;
}

function updateLyricDom() {
  const list = document.querySelector<HTMLDivElement>("#lyrics-list");
  if (!list || lyricsLines.length === 0) {
    return;
  }

  const lineElements = list.querySelectorAll<HTMLElement>(".lyric-line");
  lineElements.forEach((lineElement) => {
    const lineIndex = Number(lineElement.dataset.lineIndex);
    const distance = Math.abs(lineIndex - activeLineIndex);

    lineElement.classList.toggle("active", lineIndex === activeLineIndex);
    lineElement.classList.toggle("far", distance > 4);
  });

  const activeElement =
    activeLineIndex < 0
      ? null
      : list.querySelector<HTMLElement>(`.lyric-line[data-line-index="${activeLineIndex}"]`);
  activeWordElements = [...(activeElement?.querySelectorAll<HTMLElement>(".lyric-word") ?? [])];
  activeWordProgress = activeWordElements.map(() => -1);

  if (activeLineIndex !== lastScrolledLineIndex) {
    lastScrolledLineIndex = activeLineIndex;
    if (activeLineIndex < 0) {
      list.scrollTo({ top: 0, behavior: "auto" });
      return;
    }
    activeElement?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function getLyricsRenderKey() {
  const romanizedMode = effectiveLyricsScript();

  if (!currentMedia.hasSession) {
    return `no-session:${romanizedMode}:${lyricsRenderGeneration}`;
  }

  if (
    lyricsMode === "searching" ||
    lyricsMode === "missing" ||
    lyricsMode === "error" ||
    lyricsMode === "instrumental" ||
    lyricsMode === "excluded"
  ) {
    return `${lyricsMode}:${currentTrackKey}:${romanizedMode}:${lyricsNotice}:${lyricsRenderGeneration}`;
  }

  if (lyricsLines.length === 0) {
    return `missing:${currentTrackKey}:${romanizedMode}:${lyricsRenderGeneration}`;
  }

  // Content changes always bump lyricsRenderGeneration via invalidateLyricsRender,
  // so polling can skip a full DOM rebuild without hashing every lyric line.
  return `${lyricsMode}:${romanizedMode}:${currentTrackKey}:${lyricsRenderGeneration}`;
}

function invalidateLyricsRender() {
  renderedLyricsKey = "";
  lyricsRenderGeneration += 1;
}

/** Romanized and Both are offered only for songs that have a romanization. */
function romanizationAvailable() {
  return !currentLyricsResult || hasRomanization(currentLyricsResult);
}

function effectiveLyricsScript() {
  return romanizationAvailable() ? settings.lyricsScript : "original";
}

/** Both fills the second line, so the translation has no room beside it. */
function translationVisible() {
  return settings.showTranslation && effectiveLyricsScript() !== "both";
}

function renderLyricsScript() {
  const available = romanizationAvailable();
  const script = effectiveLyricsScript();
  document.querySelectorAll<HTMLButtonElement>("[data-lyrics-script]").forEach((button) => {
    const selected = button.dataset.lyricsScript === script;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-checked", String(selected));
    if (button.dataset.lyricsScript !== "original") {
      button.disabled = !available;
      button.title = available ? "" : t("This song has no romanization");
    }
  });
  // The settings window does not know the song, so the switch stays usable: the
  // overlay decides per song whether the romanization takes the translation's line.
  document.querySelector<HTMLInputElement>("#show-translation")!.checked = settings.showTranslation;
  document.querySelector<HTMLElement>("#translation-hint")!.textContent =
    settings.lyricsScript === "both"
      ? t("Hidden on songs shown with Original + romanized: it needs the same line")
      : t("A second line under each lyric, when there is one");
}

function renderSettings() {
  const panel = document.querySelector<HTMLElement>("#settings-panel")!;
  const overlay = document.querySelector<HTMLElement>("#overlay");
  overlay?.classList.toggle("settings-open", settingsOpen);
  panel.hidden = !settingsOpen;

  document.querySelector<HTMLInputElement>("#opacity")!.value = String(
    Math.round(settings.opacity * 100),
  );
  document.querySelector<HTMLInputElement>("#blur-intensity")!.value = String(
    settings.blurIntensity,
  );
  document.querySelector<HTMLInputElement>("#font-size")!.value = String(settings.fontSize);
  document.querySelector<HTMLInputElement>("#line-spacing")!.value = String(
    Math.round(settings.lineSpacing * 200),
  );
  document.querySelector<HTMLInputElement>("#start-login")!.checked = settings.startAtLogin;
  document.querySelector<HTMLInputElement>("#start-minimized")!.checked = settings.startMinimized;
  document.querySelectorAll<HTMLButtonElement>("[data-language]").forEach((button) => {
    const selected = button.dataset.language === settings.language;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-checked", String(selected));
  });
  document.querySelector<HTMLInputElement>("#word-sync")!.checked = settings.wordSync;
  document.querySelectorAll<HTMLButtonElement>("[data-backdrop-material]").forEach((button) => {
    const selected = button.dataset.backdropMaterial === settings.backdropMaterial;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-checked", String(selected));
  });
  renderLyricsScript();
  renderAccentPicker();
  renderSettingValues();
  renderHotkeyStatuses();
}

function renderSettingValues() {
  document.querySelector<HTMLOutputElement>("#opacity-value")!.value =
    `${Math.round(settings.opacity * 100)}%`;
  document.querySelector<HTMLOutputElement>("#blur-intensity-value")!.value =
    `${settings.blurIntensity}%`;
  document.querySelector<HTMLOutputElement>("#font-size-value")!.value =
    `${Math.round(settings.fontSize * 100)}%`;
  document.querySelector<HTMLOutputElement>("#line-spacing-value")!.value =
    `${Math.round(settings.lineSpacing * 200)}%`;
  renderRangeProgress();
}

function renderRangeProgress() {
  document.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach((input) => {
    const minimum = Number(input.min);
    const maximum = Number(input.max);
    const progress = ((Number(input.value) - minimum) / (maximum - minimum)) * 100;
    input.style.setProperty("--range-progress", `${progress}%`);
  });
}

function applySettings() {
  const root = document.documentElement;
  const overlay = document.querySelector<HTMLElement>("#overlay");
  root.style.setProperty("--overlay-opacity", String(settings.opacity));
  root.style.setProperty("--backdrop-blur", `${settings.blurIntensity * 0.2}px`);
  root.style.setProperty("--lyric-size-scale", String(settings.fontSize));
  root.style.setProperty("--line-spacing", `${settings.lineSpacing}em`);
  applyGradient();
  renderSettingValues();
  overlay?.classList.toggle("click-through", settings.clickThrough);
  overlay?.classList.toggle("accent-text", usesAccentText());
  void applyOverlayInteractivity();
}

/**
 * Accent-tinted lyrics belong to the see-through glass only: macOS Clear
 * (acrylic) is the open glass while Regular (mica) is the frosted one.
 * Windows is fixed to Acrylic, which keeps the standard white text, so
 * accent text is effectively macOS Clear only.
 */
function usesAccentText() {
  if (PLATFORM === "windows") return false;
  return settings.backdropMaterial === "acrylic";
}

async function syncSettingsAccent() {
  if (!tauriAvailable || !isSettingsWindow || settings.accentMode !== "dynamic") return;
  try {
    const media = await invoke<MediaState>("get_media_state");
    // While the reader is busy the backend answers with a placeholder, which has no song to tint for.
    if (media.status === "Media session is starting") return;
    currentMedia = media;
    renderedGradientKey = "";
    applyGradient();
  } catch {}
}

async function applyOverlayInteractivity() {
  if (!appWindow) {
    return;
  }
  const key = [settings.backdropMaterial, settings.blurIntensity, settings.clickThrough].join("|");
  if (key === appliedInteractivityKey) return;
  appliedInteractivityKey = key;
  try {
    await invoke("set_window_material", {
      material: settings.backdropMaterial,
      intensity: settings.blurIntensity,
    });
  } catch {
    // Not applied, so the next call tries again.
    appliedInteractivityKey = "";
  }
  if (isSettingsWindow) return;
  // Not the window API: on macOS it drops the overlay to the standard floating level,
  // below full-screen windows. The backend command raises the level again.
  await safeInvoke("set_always_on_top", { enabled: true });

  await safeWindowAction(() => appWindow.setIgnoreCursorEvents(settings.clickThrough));
}

async function safeWindowAction(action: () => Promise<void> | undefined) {
  try {
    await action();
  } catch {}
}

async function safeInvoke(command: string, args?: Record<string, unknown>) {
  try {
    await invoke(command, args);
  } catch {}
}

function logSync(event: string, details: Record<string, unknown>) {
  const entry = { timestampMs: formatSyncTimestamp(Math.round(performance.now())), ...details };
  if (!tauriAvailable) {
    console.info(`[sync] ${event}`, entry);
    return;
  }

  void invoke("log_sync_diagnostic", { event, details: JSON.stringify(entry) }).catch(() => {});
}

function applyGradient() {
  const nextGradientKey =
    settings.accentMode === "manual"
      ? `manual:${settings.accentColor}`
      : `${currentMedia.artist}:${currentMedia.title}`;
  if (nextGradientKey === renderedGradientKey) {
    return;
  }
  renderedGradientKey = nextGradientKey;

  const accent =
    settings.accentMode === "manual"
      ? settings.accentColor
      : hslToHex(hashHue(nextGradientKey), 0.75, 0.66);
  const root = document.documentElement.style;
  root.setProperty("--accent", accent);
  root.setProperty("--on-accent", readableTextOn(accent));
}

function loadSettings(): SettingsState {
  return decodeSettings(localStorage.getItem(SETTINGS_STORAGE_KEY));
}

function saveSettings() {
  // Pinning is toggled on the overlay, so the settings window's copy can be stale.
  // Keeping the overlay's last saved value stops a settings change from unpinning it.
  if (isSettingsWindow) settings.clickThrough = loadSettings().clickThrough;
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  if (tauriAvailable && isSettingsWindow) {
    void emit("settings-updated", settings);
  }
}

function clearLyricsCache() {
  window.clearTimeout(lyricsErrorRetryTimer);
  lyricsRetryBudget.reset();
  void lyricCache.clear();
  wordSyncTried.clear();
  console.info("[latency] lyrics cache cleared");
}

function hashHue(input: string) {
  let hash = 0;
  for (let index = 0; index < input.length; index += 1) {
    hash = (hash * 31 + input.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function showSettingsTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]").forEach((tab) => {
    const selected = tab.dataset.settingsTab === name;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
  document.querySelectorAll<HTMLElement>("[data-settings-page]").forEach((page) => {
    page.hidden = page.dataset.settingsPage !== name;
  });
}

function setManualAccent(color: string) {
  settings.accentMode = "manual";
  settings.accentColor = normalizeHexColor(color);
  saveSettings();
  applySettings();
  renderAccentPicker();
}

function renderAccentPicker() {
  const dynamic = settings.accentMode === "dynamic";
  document.querySelector("#accent-card")!.classList.toggle("dynamic", dynamic);
  document.querySelector<HTMLInputElement>("#accent-dynamic")!.checked = dynamic;
  document.querySelector<HTMLInputElement>("#accent-color-hex")!.value = settings.accentColor;
  document.querySelectorAll<HTMLButtonElement>("[data-accent-preset]").forEach((candy) => {
    candy.classList.toggle("active", candy.dataset.accentPreset === settings.accentColor);
  });
  // Colours more saturated than the wheel offers still sit on its rim.
  const { hue, saturation } = hexToHsv(settings.accentColor);
  const reach = Math.min(1, saturation / WHEEL_MAX_SATURATION) * 50;
  const angle = (hue * Math.PI) / 180;
  const handle = document.querySelector<HTMLElement>("#accent-wheel-handle")!;
  handle.style.left = `${50 + Math.sin(angle) * reach}%`;
  handle.style.top = `${50 - Math.cos(angle) * reach}%`;
  handle.style.background = settings.accentColor;
}

function hsvToHex(hue: number, saturation: number, value: number) {
  const channel = (n: number) => {
    const k = (n + hue / 60) % 6;
    return value - value * saturation * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return toHex([channel(5), channel(3), channel(1)]);
}

function hslToHex(hue: number, saturation: number, lightness: number) {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    return lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return toHex([channel(0), channel(8), channel(4)]);
}

function hexToHsv(hex: string) {
  const [r, g, b] = hexChannels(hex).map((channel) => channel / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hue = 0;
  if (delta) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
  }
  return { hue: (hue * 60 + 360) % 360, saturation: max ? delta / max : 0 };
}

/** Dark text on light accents, light text on dark ones, so filled keys stay readable. */
function readableTextOn(hex: string) {
  const [r, g, b] = hexChannels(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#24120c" : "#fff8f0";
}

function hexChannels(hex: string) {
  const value = Number.parseInt(hex.replace("#", ""), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex(channels: number[]) {
  return `#${channels
    .map((channel) =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
    .toUpperCase()}`;
}

function sliderRow(
  id: string,
  label: string,
  min: number,
  max: number,
  step: number,
  ends: keyof typeof SLIDER_ENDS,
) {
  const [low, high] = SLIDER_ENDS[ends];
  return `
    <div class="slider-row">
      <label class="slider-label" for="${id}"><span>${label}</span><output id="${id}-value"></output></label>
      <div class="slider-track">
        <span aria-hidden="true">${low}</span>
        <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" />
        <span aria-hidden="true">${high}</span>
      </div>
    </div>`;
}

function hotkeyCard(action: HotkeyAction, label: string, description = "") {
  return `
    <div class="hotkey-card" data-hotkey-action="${action}">
      <span class="hotkey-label"><strong>${label}</strong>${description ? `<small>${description}</small>` : ""}</span>
      <span class="hotkey-value">
        <button class="hotkey-reset" type="button" title="${t("Restore default")}" aria-label="${t("Restore the default {label} shortcut", { label: label.toLowerCase() })}">${icons.arrowPath}</button>
        <button class="hotkey-input" type="button" aria-label="${t("{label} shortcut", { label })}">${keycaps(DEFAULT_HOTKEYS[action])}</button>
      </span>
    </div>`;
}

/** Renders a shortcut as one keycap per key, with arrows drawn as arrows. */
function keycaps(accelerator: string) {
  return formatAccelerator(accelerator)
    .split(" + ")
    .map((key) => `<kbd>${escapeHtml(ARROW_KEYCAPS[key] ?? key)}</kbd>`)
    .join("");
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return map[char];
  });
}
