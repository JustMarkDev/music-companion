# Platform support

| Area              | Windows 10/11                    | macOS 11 and later                                     |
| ----------------- | -------------------------------- | ------------------------------------------------------ |
| Media source      | Windows Media Transport Controls | `MediaRemote`, through a bundled adapter               |
| Backdrop          | Mica or Acrylic                  | Liquid Glass on macOS 26, `NSVisualEffectView` earlier |
| Click-through     | `Ctrl+Shift+L`                   | `⇧⌘L`                                                  |
| Next / previous   | `Ctrl+→`, `Ctrl+←`               | `⌃⌘→`, `⌃⌘←`                                           |
| Play / pause      | `Ctrl+Shift+Space`               | `⇧⌘Space`                                              |
| Volume up / down  | `Ctrl+Up`, `Ctrl+Down`           | `⌃⌘Up`, `⌃⌘Down`                                       |
| Install           | `.exe` installer                 | From source                                            |
| Automatic updates | Yes                              | No                                                     |

## Which player is followed on Windows

- A playing session beats a paused one. If several are playing, the one that started last wins.
- When it stops, the overlay returns to whatever is still playing.
- When nothing is playing, the last song stays on screen.
- Browser tabs count as players. Games and apps that report only their own name are ignored.

## How macOS reads playback

Since macOS 15.4, Apple blocks `MediaRemote` for ordinary apps. Music Companion bundles
[`mediaremote-adapter`](https://github.com/ungive/mediaremote-adapter), loaded through
`/usr/bin/perl`, which still has access.

If the adapter fails, for example after a macOS update, the overlay falls back to AppleScript. That
needs the Automation permission and sees only Music and Spotify, not browsers. The Rust log shows
which one is in use.
