# Platform support

| Area                         | Windows 10/11                           | macOS 11 and later                                                     |
| ---------------------------- | --------------------------------------- | ---------------------------------------------------------------------- |
| Media session                | Windows Media Transport Controls (WMTC) | `MediaRemote`, read through the bundled adapter                        |
| Overlay backdrop             | Mica or Acrylic                         | Liquid Glass on macOS 26, `NSVisualEffectView` earlier                 |
| Stacking                     | Repeated topmost re-assertion           | Raised window level, visible on every Space and beside fullscreen apps |
| Start at login               | `Run` registry key                      | Launch agent                                                           |
| Click-through toggle         | `Ctrl+Shift+L`                          | `⇧⌘L`                                                                  |
| Next / previous / play-pause | `Ctrl+→`, `Ctrl+←`, `Ctrl+Shift+Space`  | `⌃⌘→`, `⌃⌘←`, `⇧⌘Space`                                                |
| Packaging                    | NSIS `.exe` installer                   | Built from source (no published installer)                             |
| Automatic updates            | Yes, signed                             | No (local builds only)                                                 |

macOS transport shortcuts include Command because macOS reserves `Ctrl+→` and
`Ctrl+←` for Mission Control.

## Which player the overlay follows on Windows

Windows reports every app that registers a media session, and the overlay picks one
on each read, so it never stays glued to the first player that appeared at login:

- A session that is playing beats one that is not. Browsers count like any other
  player, so YouTube Music or Spotify on the web works the same as a desktop app.
- With several sessions playing, the one that started last wins, because that is the
  one you just asked for. Pausing it hands the overlay back to whatever is still playing.
- Players already playing when Music Companion starts keep whichever one the overlay
  was following, then the one Windows considers current, then a desktop app over a browser.
- With nothing playing, the last followed session stays on screen with its lyrics, and a
  session that appears paused never takes over.
- Sessions that report no title or artist, or that are closed, are skipped when anything
  better exists.
- Sessions that only report the app's own name as their title, with no artist or album
  (games and other apps that emit sound), are ignored completely, so they cannot take
  over from a music player.

A video that plays with sound in a browser tab is a player like any other, so it takes
over while it plays and the overlay returns to the music when it ends or is paused.

## How macOS reads the now-playing session

macOS has no public equivalent of WMTC, and since macOS 15.4 Apple has refused
`MediaRemote` access to applications without a private entitlement. Music
Companion therefore bundles [`mediaremote-adapter`](https://github.com/ungive/mediaremote-adapter)
(BSD 3-Clause) as a pinned submodule under `src-tauri/vendor/`. The adapter is
loaded by `/usr/bin/perl`, which Apple still entitles, and streams metadata,
position, playback state, and the owning application for every player the system
knows about. Playback commands travel back the same way.

If that adapter cannot reach `MediaRemote`, the overlay falls back to AppleScript
against Music and Spotify. The fallback asks for Automation permission on first
use and cannot see browser sessions, so YouTube and other web players stop
appearing until the adapter works again. The Rust log records which backend is
active at startup. With the adapter working, AppleScript is still asked about Music and
Spotify, only while one of them is running, when a browser holds the system's now-playing
slot and is not playing, or reports nothing, so a paused Music or Spotify is not hidden behind an
old browser tab. A browser that is playing is never replaced by them.

Because the adapter depends on a private framework, a future macOS release could
break it. The AppleScript fallback exists so the overlay keeps working if that
happens.
