# Contributing

Issues and pull requests are welcome. Discuss large changes first. Pull request titles follow
Conventional Commits, because releases are generated from them.

## Development

You need Bun, Node.js 20 or newer, and stable Rust, plus:

- **Windows:** the Rust MSVC toolchain and Microsoft WebView2 Runtime.
- **macOS 11 or later:** Xcode Command Line Tools and CMake (`brew install cmake`).

```bash
git clone --recurse-submodules https://github.com/JustMarkDev/music-companion.git
cd music-companion
bun install --frozen-lockfile
vp run tauri:dev
```

In an existing clone, run `git submodule update --init --recursive`.

To see the interface with a sample song in a browser, run `bun run dev` and open
`http://127.0.0.1:1421/`. Add `?view=settings` for the settings window.

## Quality checks

```bash
bun run check
bun run lint
bun run format:check
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
bun run build
bun audit
cd src-tauri && cargo audit
```

To find out why a song's lyrics are missing or wrong:

```bash
LYRICS_PROBE='Title|Artist|durationMs' bun run probe:lyrics
```

`bun run fuzz:lyrics` checks several hundred real songs against the public services. It is slow;
narrow it with `LYRICS_FUZZ_FILTER` or `LYRICS_FUZZ_SAMPLE`. The report goes to
`src-tauri/target/lyrics-fuzz`.

## Build and release

```bash
vp run tauri:build
vp run tauri:build:windows
vp run tauri:build:macos
```

The universal macOS build needs
`rustup target add aarch64-apple-darwin x86_64-apple-darwin`. Artifacts go to
`src-tauri/target/<target>/release/bundle/`.

Releases come from `v*` tags and contain only the signed Windows installer. If a build fails after
the tag exists, use **Re-run failed jobs** on the same run.

Keep every GitHub Action pinned to a commit SHA: the release job holds the updater signing key.

## Project structure

- `src/`: overlay, settings and lyric timing.
- `src-tauri/src/`: Rust backend. `lyrics.rs` finds lyrics, `ttml.rs` parses them, and files ending
  in `_macos` or `_windows` hold platform code.
- `src-tauri/vendor/`: the macOS MediaRemote adapter, a pinned submodule.
