<div align="center">

<p align="center">
  <img src="icons/aria-logo.svg" width="212" alt="Aria">
</p>

**A local-first music and audiobook library and player for Linux.**

<p align="center">
  <a href="https://gitlab.com/MisterCD-Linux/Aria/-/releases/permalink/latest"><strong>Download</strong></a> ·
  <a href="https://mistercd-linux.gitlab.io/Aria/">Website</a> ·
  <a href="https://mistercd-linux.gitlab.io/Aria/demo/">Live demo</a> ·
  <a href="https://gitlab.com/MisterCD-Linux/Aria">Source</a>
</p>

</div>

## About

Aria turns your audio collection into one fully featured library, kept entirely on your own computer. It imports your files, pulls in artwork, metadata, artist info, BPM, and key signatures, and gives you a fast player with an equalizer, a real-time visualizer, and a flexible queue. Its word-level lyrics editor helps you build timed lyrics, and an optional Auto-Time feature can help jump start your word-level lyrics timing.

Aria also handles the physical side of a music library: play and rip CDs, burn audio/data/MP3 discs, back up a library across multiple discs, and restore it later. No account, no cloud, no subscription.

*Screenshots in this README use a small public-domain/CC demo library.*

## Highlights

### Music library

- Your whole library lives on your computer: tracks, albums, artists, favorites, ratings, and play counts
- Import whole folders at once; Aria re-scans when files change
- Sort, search, and filter tracks and favorites, and choose which columns to show
- Home page with a rotating banner, listening stats, recently played, most played, and genre "moods"
- Artist and album pages with photos, bios, and clickable genre tags
- Playlists: create, reorder, add tracks from anywhere in the app, and give each card a custom color

<p align="center">
  <img src="screenshots/Aria-home.png" alt="Aria home page" width="100%">
</p>

<table>
  <tr>
    <td width="50%"><img src="screenshots/Aria-artists.png" alt="Artist page" width="100%"></td>
    <td width="50%"><img src="screenshots/Aria-albums.png" alt="Album page" width="100%"></td>
  </tr>
</table>

### Playback

- High-quality playback with gapless transitions and crossfade
- A persistent play queue: play now, play next, add to queue, or start Smart DJ
- 10-band equalizer with presets and custom settings, plus a limiter
- Playback speed, repeat modes, seeking, and volume, with keyboard shortcuts
- Media keys, desktop integration, and task-completion notifications

### Visualizer

- Real-time audio visualizer page and mini visualizer on player controls bar
- Synced lyrics can be shown as a full-screen overlay, with word highlighting and background-vocal support

<p align="center">
  <img src="screenshots/Aria-visualizer.png" alt="Visualizer with synced lyrics" width="100%">
</p>

### Metadata

- Fills in missing song info from online music databases
- Downloads album covers and can write artwork and tags back into your files
- Detects BPM and musical key
- Artist photos and bios
- Single-song and album-wide metadata editing
- Drag audio files straight into the editor to edit tags without importing them, and drop an image onto the cover to set artwork

<p align="center">
  <img src="screenshots/Aria-metadata-editor.png" alt="Metadata editor" width="100%">
</p>

### Lyrics

- Precise word-by-word editor: drag words, fill gaps, shift timings, merge/split lines, and fix overlaps
- Imports and exports the common lyrics formats listed below
- Loads sidecar lyrics or looks them up online automatically
- Line-aligned translation panel for foreign-language lyrics
- Re-lookup online lyrics without clearing local files
- Optional Auto-Time feature to help jumpstart your word-level lyrics sync (runs completely on your machine)

<p align="center">
  <img src="screenshots/Aria-lyrics-editor.png" alt="Word-level lyrics editor" width="100%">
</p>

### Auto-Time

Syncing lyrics word-by-word is tedious. Auto-Time can generate a draft word-level alignment from the audio for some songs. Results vary a lot: sometimes it is close, often it is rough, and most songs require substantial correction. Works best on rap/hip-hop. Treat it as an optional starting point, not a guaranteed sync. The editor remains fully in your control.

- Processes the vocal track and generates draft timestamps
- Optional vocal separation can help on some recordings
- Can run on CPU or GPU (CPU not recommended); Aria picks a backend automatically. Only compatible with AMD or NVIDIA discrete GPUs
- Runs 100% on your hardware; nothing is sent to an online server

Everything Auto-Time needs installs automatically on first use, so there is nothing to set up in advance.

### Audiobooks

- Folder-based audiobook library with automatic chapter detection
- Per-book and per-chapter progress, resume, and completion tracking
- Bookmarks with notes in the book reader
- Built-in EPUB/PDF/comic book reader with a clean two-page layout
- Book files and cover art in each book folder

<p align="center">
  <img src="screenshots/Aria-audiobook.png" alt="Audiobook reader" width="100%">
</p>

### Internet radio

- Browse thousands of stations, save favorites, see what's playing, and rewind live streams
- Station artwork and now-playing metadata when the stream provides it

<p align="center">
  <img src="screenshots/Aria-internet-radio.png" alt="Internet radio" width="100%">
</p>

### CDs and optical media

- Play audio CDs directly in Aria, with CD-Text and MusicBrainz metadata
- Override or correct CD metadata before ripping or burning
- Rip tracks to your library
- Burn audio CDs, data discs, and MP3 CDs, with verification and eject
- Music Backup: split a large library across multiple discs with a manifest, then restore it later
- Optional CD autoplay

### Conversion and integrations

- Batch-convert tracks between common audio formats
- File associations: optionally make Aria the default audio player and open audio files from the file manager
- Opening a file forwards it to the running Aria instance instead of starting a second copy

### Settings and reliability

- Theme system with default presets, saved custom themes, and a full color editor
- Custom keyboard shortcuts
- Automatic app-data backups with known-good snapshots
- Sleep timer and wake alarm
- Diagnostics export with redacted logs and environment info
- Rotating app and error logs for troubleshooting

<p align="center">
  <img src="screenshots/Aria-theme.png" alt="Theme settings and custom color editor" width="100%">
</p>

## Installation

Aria’s AppImage requires a 64-bit Linux system with **glibc 2.39 or newer** — for example Ubuntu 24.04+, Linux Mint 22+, Debian 13+, or Fedora 40+. It does not run on Ubuntu 22.04 or older.

[Download the latest AppImage](https://gitlab.com/MisterCD-Linux/Aria/-/releases/permalink/latest) and run it:

```bash
chmod +x Aria-x86_64.AppImage
./Aria-x86_64.AppImage
```

If your system does not have FUSE 2 available, either install your distribution’s FUSE 2 package (for example `sudo apt install libfuse2t64` on Ubuntu 24.04) or run:

```bash
./Aria-x86_64.AppImage --appimage-extract-and-run
```

The AppImage is self-contained: it bundles the app **and** its interface engine (Qt WebEngine), so it runs offline with no first-run download. One larger component installs automatically when needed:

- **Auto-Time tools** install the first time you use Auto-Time.

If the bundled interface engine doesn’t work on a system, Aria includes a fallback that can install a compatible Qt runtime from PyPI and use that instead.

## Supported audio formats

Playback and library import: MP3, FLAC, WAV, OGG/Vorbis (`.ogg`, `.oga`), Opus, AAC, M4A/M4B, WMA, AIFF (`.aiff`, `.aif`), APE (Monkey's Audio), TTA, TAK, WavPack (`.wv`), Matroska Audio (`.mka`), Wave64 (`.w64`), CAF (`.caf`), MP1/MP2, Speex (`.spx`), and DSD (`.dsf`).

## Supported lyrics formats

|            | Formats                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Import** | LRC (standard & enhanced), SRT, VTT, TTML, YouTube XML (SRV1-3), YouTube JSON3, LRCLIB, Audacity Labels, plain text                                    |
| **Export** | LRC, SRT, VTT, TTML, Audacity Labels, plus word-level variants: Enhanced LRC, VTT (Words), TTML (Words), YouTube SRV3 (Words), Audacity Labels (Words) |

## Building from source

Aria's desktop app ships as a self-contained AppImage. To build it yourself:

1. **Install build dependencies** (Debian/Ubuntu):

   ```bash
   sudo bash scripts/setup_build_env.sh
   ```

   This installs the tools the build needs (Node.js 20.19+ or 22.12+, npm, `binutils`, `mpv`, `ffmpeg`) plus the runtime libraries that get bundled into the AppImage.

2. **Build the AppImage**:

   ```bash
   ./scripts/build_appimage.sh
   ```

   This builds the Vite frontend, freezes the Python core with PyInstaller, and assembles the AppImage.

3. **Output**: `build/appimage/Aria-x86_64.AppImage`, a single executable file, plus `Aria-x86_64.AppImage.sha256` for verification.

Notes:

- **Qt is bundled (pinned), with an on-demand fallback.** The AppImage ships a pinned Qt WebEngine runtime so it runs offline with no first-run download. If a system update ever breaks it, Aria installs a compatible runtime from PyPI into `~/.local/share/Aria/qt-runtime` and prefers that. No Qt installation is required to build.
- **The Auto-Time stack is also on-demand.** Torch and friends install into `~/.local/share/Aria/auto-time-venv` the first time you use Auto-Time.
- **No system Python is needed.** The build downloads a self-contained CPython (python-build-standalone).
- **Book conversion is built in.** EPUB, PDF, DOCX, TXT, HTML, FB2, and comic archives convert to reader HTML automatically.
- **CI**: the included GitLab pipeline runs the checks on branches and merge requests, then builds and publishes the AppImage for `v*` tags.

## Data locations

All user data lives under the standard XDG directories:

| Data                          | Location                            |
| ----------------------------- | ----------------------------------- |
| Settings                      | `~/.config/Aria/config.json`        |
| Custom themes                 | `~/.config/Aria/custom_themes.json` |
| Library database              | `~/.local/share/Aria/library.db`    |
| Covers & artist images        | `~/.local/share/Aria/covers/`       |
| Database backups              | `~/.local/share/Aria/backups/`      |
| Qt runtime (on demand)        | `~/.local/share/Aria/qt-runtime/`   |
| Auto-Time runtime (on demand) | `~/.local/share/Aria/auto-time-venv/`      |
| Book conversion cache         | `~/.cache/Aria/book_cache/`         |
| Logs and runtime state        | `~/.local/state/Aria/`              |

## Acknowledgements

Aria builds on many open-source projects. See [THANKS.md](THANKS.md) and [MODEL_SOURCES.md](MODEL_SOURCES.md) for details and licenses.

## License

GNU Affero General Public License v3.0. See [LICENSE](LICENSE) for full text.
