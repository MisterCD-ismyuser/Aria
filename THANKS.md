# Thanks

Aria wouldn't be possible without these amazing open-source projects, APIs, and creative tools. Thank you.

---

## Desktop Framework

**PyQt6 & PyQt6-WebEngine** — Qt6 bindings for Python. The window, menus, and embedded browser that runs the whole UI.
`GPL v3` | https://www.riverbankcomputing.com/software/pyqt/

---

## Auto-Time & Machine Learning

| Project                           | For                            | License      |
| --------------------------------- | ------------------------------ | ------------ |
| **NVIDIA NeMo (Parakeet)**        | ASR transcription engine       | Apache 2.0   |
| **Qwen3-ASR**                     | ASR transcription engine       | Apache 2.0   |
| **BS-RoFormer** (audio-separator) | Vocal separation               | Apache 2.0   |
| **Demucs** (Meta)                 | Vocal separation               | MIT          |
| **PyTorch**                       | Deep learning foundation       | BSD-3-Clause |
| **HuggingFace Transformers**      | Model loading & inference      | Apache 2.0   |
| **Optuna**                        | Hyperparameter optimization    | MIT          |
| **ONNX Runtime**                  | Cross-platform model inference | MIT          |

---

## Audio Playback & Processing

**mpv** — Media player used as the audio playback engine. Dual-instance design for gapless crossfade.
`GPL v2+` | https://mpv.io

**ffmpeg / ffprobe** — Audio metadata reading/writing, cover art extraction, format conversion.
`LGPL v2.1+` | https://ffmpeg.org

| Library        | For                                          | License      |
| -------------- | -------------------------------------------- | ------------ |
| **librosa**    | Audio analysis (spectrograms, BPM, features) | ISC          |
| **soundfile**  | Audio file I/O                               | BSD-2-Clause |
| **PyLoudnorm** | Loudness normalization                       | MIT          |
| **resampy**    | Audio resampling                             | MIT          |
| **julius**     | Audio processing utilities                   | MIT          |
| **lameenc**    | MP3 encoding                                 | MIT          |

---

## Visualizer

**Three.js** — 3D graphics engine powering all visualizer modes.
`MIT` | https://threejs.org

**Vissonance** — The audio visualizer modes (Barred, Fracture, Iris, Silk, Siphon, Tricentric) were ported from this project.
`MIT` | https://github.com/capnmidnight/Vissonance/

---

## Lyrics Editor

**[LyricsEditor](https://github.com/dotslashgabut/lyricseditor)** — The primary inspiration for Aria's lyrics editor workflow, timeline design, and word-level editing features. Many of the editor's tools, drag interactions, and UI patterns were adapted from this project.
`MIT` | https://github.com/dotslashgabut/lyricseditor

---

## Icons

**Font Awesome Free v6.7.2** — The icon set used throughout the entire interface. Icons are CC BY 4.0, fonts are SIL OFL 1.1.
*Attribution required* | https://fontawesome.com/license/free

---

## Fonts & Design

| Font               | Used For                                                     | Notes                                                                                                                                          |
| ------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dancing Script** | Aria logo/wordmark, combined with the custom music-note mark | Designed by Pablo Impallari and Igino Marini. SIL OFL 1.1. The logo ships as vector paths — the font file itself is **not** bundled with Aria. |
| **Crewniverse**    | Original design of the mute-icon "X"                         | Freeware font (author's terms apply). Not bundled: the runtime mute icon is redrawn as vector strokes, so the font is never distributed.       |
| **Techna Sans**    | Default Aria interface font                                  | Designed by Carl Enlund. SIL Open Font License 1.1. Font file bundled.                                                                         |

---

## E-Book Reader

| Library          | For                                       | License      |
| ---------------- | ----------------------------------------- | ------------ |
| **pdfjs-dist**   | PDF rendering in the reader               | Apache 2.0   |
| **PyMuPDF**      | PDF text extraction for e-book conversion | AGPL v3      |
| **pdfminer.six** | PDF text extraction                       | MIT          |
| **mammoth**      | DOCX to HTML conversion                   | BSD-2-Clause |
| **lxml**         | XML/HTML parsing                          | BSD-3-Clause |

---

## Metadata & Online Lookups

**MusicBrainz** — Music metadata database used for album, artist, and track lookups. Data is CC-BY-NC-SA.
*Attribution required for public display* | https://musicbrainz.org

**Cover Art Archive** — Album cover art by MusicBrainz release ID.
https://coverartarchive.org

**Wikipedia** — Artist biographies, audiobook descriptions, and article search via the REST API and Action API.
https://en.wikipedia.org/api/rest_v1/

**TheAudioDB** — Artist images and biographies.
https://www.theaudiodb.com

**LRCLIB** — Community synced lyrics search and retrieval.
https://lrclib.net

**DuckDuckGo** (via ddgs) — Image search for cover art.
https://duckduckgo.com

---

## Python & Tooling

| Library           | For                                                             | License             |
| ----------------- | --------------------------------------------------------------- | ------------------- |
| **Pillow**        | Image processing                                                | Historical MIT-like |
| **numpy**         | Numerical computation                                           | BSD-3-Clause        |
| **jeepney**       | Pure-Python D-Bus client — powers the MPRIS desktop integration | MIT                 |
| **Hydra**         | Configuration framework                                         | MIT                 |
| **sentencepiece** | Tokenization                                                    | Apache 2.0          |
| **editdistance**  | Edit distance computation                                       | MIT                 |
| **jiwer**         | Word error rate computation                                     | Apache 2.0          |
| **Vite**          | Frontend build tool                                             | MIT                 |
| **protobuf**      | Protocol Buffers                                                | BSD-3-Clause        |

---

## Desktop Integration

**MPRIS D-Bus Interface Specification** — The freedesktop.org media player remote control interface Aria exposes so desktop environments, media keys, and other players can control it.
https://specifications.freedesktop.org/mpris-spec/latest/

**jeepney** — Pure-Python D-Bus client used to implement the MPRIS service without system D-Bus bindings.
`MIT` | https://gitlab.com/takluyver/jeepney

---

## Why AGPL v3?

Aria is licensed under the **GNU Affero General Public License v3.0** because I believe in free software. I believe in actually owning the things you buy — that no one should ever be able to tell you what you can and can't do with things you own. Knowledge should be shared, not hoarded.

---

*If I've missed anyone, it's not intentional — open an issue or pull request.*
