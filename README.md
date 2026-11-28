<div align="center">

<p align="center">
  <img src="icons/aria-logo.svg" width="212" alt="Aria">
</p>

**A local-first music and audiobook library, player, and word-level lyrics studio for Linux.**

</div>

## About

Aria is a desktop app that turns your audio collection into one fully featured library, kept entirely on your own computer. It imports your files, pulls in artwork, metadata, artist info, BPM, and key signatures, and gives you a fast player with an equalizer, a real-time visualizer, and a playlist system. When you want to do more than listen, its full word-level lyrics editor and Auto-Time feature can give any song a perfectly synced lyrics or karaoke file.

## Highlights

### Music library
- Your whole library lives on your computer: tracks, albums, artists, favorites, ratings, and play counts
- Import whole folders at once; Aria re-scans when your files change, tidies up songs that were moved or deleted, and can skip short clips
- Sort, search, and filter your tracks and favorites, and choose which columns to show
- Home page with a rotating banner, stats, most-played, and genre "moods"
- Artist and album pages with photos, bios, and clickable genre tags
- Playlists: create, drag to reorder, and add to a playlist from anywhere in the app

### Playback
- High-quality playback with gapless transitions and true crossfade
- A persistent play queue: play now, play next, or add to queue
- Smart DJ: auto-fill the queue from your own library, seeded by a song, album, or artist
- 10-band equalizer with presets and custom settings, plus a built-in limiter so your audio never distorts
- Playback speed, repeat modes, skip, and volume, all with keyboard shortcuts
- Media keys and desktop widgets control play/pause and track skipping, plus notifications when tasks finish

### Visualizer
- A real-time visualizer that dances to your music, full-screen or as a mini view built into the player bar

### Metadata
- Automatically fills in missing song info from online music databases
- Downloads album covers, and can write artwork and tags back into your files
- Detects the tempo (BPM) and musical key of your songs
- Artist photos and bios
- An easy editor to fix song info, for one song or a whole album at once

### Lyrics
- A precise word-by-word editor: drag words into place, fill gaps, shift timings, merge and split lines
- Reads and writes the common lyrics formats (see below)
- Loads lyrics that sit next to your music files, or looks them up online automatically
- Translation panel: Input translations for your favorite foreign music 
- Auto-Time: automatically generate word-level timestamps from audio to speed up lyrics syncing.

### Audiobooks
- Automatic chapter detection
- Picks up right where you left off
- Bookmarks you can place anywhere in your accompanied ebooks
- A built-in book reader for EPUB, PDF, MOBI, and comic files

### Internet radio
- Browse tens of thousands of stations, save favorites, see what's playing, and rewind live streams

### Settings & reliability
- Theme system with presets, custom colors, and saved themes
- Custom keyboard shortcuts
- Automatic backups of your database, so you can always restore if something goes wrong
- Sleep timer and wake alarm

## Auto-Time

Syncing lyrics word-by-word is the most tedious part of the workflow. Auto-Time does the heavy lifting for you: it processes the audio and produces word-level timestamps that you can then refine in the editor. It is a tool to speed up the process, not a one-click answer. The editor stays fully in your control.

- Processes the vocal track and generates word-level timestamps
- Optional vocal separation for cleaner alignment
- Works with most graphics cards; Aria picks the right setup automatically the first time you use it

Everything Auto-Time needs installs automatically on first use, so there's nothing to set up in advance.

## Installation

Download the latest AppImage and run it:

```bash
chmod +x Aria-x86_64.AppImage
./Aria-x86_64.AppImage
```

The AppImage is self-contained: it bundles the app **and** its interface engine (Qt WebEngine), so it runs offline with no first-run download. One larger piece installs automatically when needed:

- **Auto-Time tools** install the first time you use Auto-Time.

If a system update ever breaks the bundled interface engine, Aria automatically downloads a compatible one and swaps to it, so updates can't permanently break the app.

## Supported audio formats

Playback and library import: MP3, FLAC, WAV, OGG/Vorbis (`.ogg`, `.oga`), Opus, AAC, M4A/M4B, WMA, AIFF (`.aiff`, `.aif`), APE (Monkey's Audio), TTA, TAK, WavPack (`.wv`), Matroska Audio (`.mka`), Wave64 (`.w64`), CAF (`.caf`), MP1/MP2, Speex (`.spx`), and DSD (`.dsf`).

OptimFROG (`.ofr`) is not supported because FFmpeg/mpv cannot decode it without an external decoder.

## Supported lyrics formats

| | Formats |
|---|---|
| **Import** | LRC (standard & enhanced), SRT, VTT, TTML, YouTube XML (SRV1-3), YouTube JSON3, LRCLIB, Audacity Labels, plain text |
| **Export** | LRC, SRT, VTT, TTML, Audacity Labels, plus word-level (karaoke) variants: Enhanced LRC, VTT (Words), TTML (Words), YouTube SRV3 (Words), Audacity Labels (Words) |

## Building from source

Aria's desktop app ships as a self-contained AppImage. To build it yourself:

1. **Install build dependencies** (Debian/Ubuntu):
   ```bash
   sudo bash scripts/setup_build_env.sh
   ```
   This installs the tools the build needs (Node.js 18+, npm, `binutils`, `mpv`, `ffmpeg`) plus the runtime libraries that get bundled into the AppImage.

2. **Build the AppImage**:
   ```bash
   ./build_appimage.sh
   ```
   This builds the frontend with PyInstaller and assembles the AppImage.

3. **Output**: `build/appimage/Aria-x86_64.AppImage`, a single executable file, plus `Aria-x86_64.AppImage.sha256` for verification.

Notes:

- **Qt is bundled (pinned), with an on-demand fallback.** The AppImage ships a pinned Qt WebEngine runtime so it runs offline with no first-run download. If a system update ever breaks it, Aria installs a compatible runtime from PyPI into `~/.local/share/Aria/qt-runtime` and prefers that. No Qt installation is required to build.
- **The Auto-Time stack is also on-demand.** Torch and friends install into `~/.local/share/Aria/ai-venv` the first time you use Auto-Time.
- **No system Python is needed.** The build downloads a self-contained CPython (python-build-standalone).
- **CI**: `.github/workflows/appimage.yml` builds the same AppImage on Ubuntu 24.04 for every tagged release.

## Data locations

All user data lives under the standard XDG directories:

| Data | Location |
|---|---|
| Settings | `~/.config/Aria/config.json` |
| Custom themes | `~/.config/Aria/custom_themes.json` |
| Library database | `~/.local/share/Aria/library.db` |
| Covers & artist images | `~/.local/share/Aria/covers/` |
| Database backups | `~/.local/share/Aria/backups/` |
| Qt runtime (on demand) | `~/.local/share/Aria/qt-runtime/` |
| Auto-Time runtime (on demand) | `~/.local/share/Aria/ai-venv/` |

## Acknowledgements

Aria builds on many open-source projects. See [THANKS.md](THANKS.md) and [MODEL_SOURCES.md](MODEL_SOURCES.md) for details and licenses.

## License

GNU Affero General Public License v3.0. See [LICENSE](LICENSE) for full text.
