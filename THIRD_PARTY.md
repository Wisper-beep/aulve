# Third-party software, ideas and media

Aulve is licensed under Apache-2.0 (see [LICENSE](LICENSE)). It is built on the open source work listed here. Exact versions are in `package-lock.json` and `engine/uv.lock`. Licenses change over time: check them again before adding or updating a dependency.

Default dependencies must have permissive licenses. Not used for that reason: essentia (AGPL-3.0), aubio (GPL-3.0), madmom (its pretrained models are for non-commercial use only).

## The desktop app

Bundled into the app by electron-vite.

| Package | License | Use |
|---|---|---|
| Electron | MIT | Desktop shell |
| React, React DOM | MIT | User interface |
| Fluent UI React v9 (`@fluentui/react-components`), Fluent UI System Icons (`@fluentui/react-icons`) | MIT | Components, theme tokens, icons |
| Mediabunny | MPL-2.0 | Frame-accurate decoding in the window (WebCodecs). File-level copyleft; its source is not modified |
| zod | MIT | Schemas for projects, annotations, briefs and interpretations |
| MCP TypeScript SDK (`@modelcontextprotocol/sdk`) | MIT | The MCP server |
| uv (shipped with the app) | MIT or Apache-2.0 | Creates the engine's Python environment on first start; `scripts/fetch-uv.mjs` checks its SHA-256 and adds its license texts |

Build and test tools, not shipped: electron-vite, electron-builder, Vite, `@vitejs/plugin-react` (all MIT), TypeScript (Apache-2.0), Vitest (MIT), Playwright (`playwright-core`, Apache-2.0).

## The analysis engine

Installed from PyPI by uv into the app's user data folder on first start; not part of the app's package, so the libraries bundled in these wheels (FFmpeg, x264, x265 and others) are downloaded on the user's machine and Aulve does not distribute them. Python itself (CPython, PSF License) is downloaded by uv the same way.

| Package | License | Use |
|---|---|---|
| PyAV (`av`) | BSD-3-Clause. Its wheels on PyPI include FFmpeg (configured as LGPL v3) together with the x264 and x265 encoders, which are GPL-2.0-or-later | Decoding, frame timestamps, audio, loudness (FFmpeg's `ebur128` filter), remuxing downloads, encoding renders (H.264 with x264 by default) |
| NumPy | BSD-3-Clause | Everything numeric |
| PySceneDetect (`scenedetect`) | BSD-3-Clause | Content scores for shot detection (the cut rules are Aulve's own) |
| OpenCV (`opencv-python-headless`) | Apache-2.0 | Colour conversion, template matching for tracking, contact sheets. Its wheels include native libraries (FFmpeg among them) under their own licenses; Aulve does not read or write video with OpenCV |
| yt-dlp, yt-dlp-ejs | Unlicense (yt-dlp-ejs: Unlicense AND MIT AND ISC) | Downloading from links |
| curl-cffi | MIT | Browser-like requests for some sites; its wheels include native libraries under their own licenses |
| requests, urllib3, certifi, brotli, websockets, pycryptodomex | Apache-2.0, MIT, MPL-2.0, MIT, BSD-3-Clause, BSD-2-Clause and Public Domain | yt-dlp's network stack |

Their own dependencies (cffi, pycparser, charset-normalizer, idna, click, tqdm, platformdirs, colorama) have permissive licenses as well (MIT, MIT-0, BSD-3-Clause, MPL-2.0 AND MIT). Development tools, not shipped: pytest, ruff (MIT).

## Ported code

`engine/src/aulve_engine/analyses/rhythm.py` is ported from [librosa](https://librosa.org) 1.0.1 (ISC License, Copyright (c) 2013--2026, librosa development team): the mel spectrogram, onset strength, onset picking, tempo estimation and beat tracking. The file keeps librosa's license notice and names the librosa function each part follows. librosa itself is not a dependency; it is loaded only by an optional reference test (`npm run test:engine:reference`).

## Ideas

Aulve borrows ideas, not code, from these projects:

- [Kymo](https://github.com/tylergibbs1/kymo) (MIT): one frame address used in labels, JSON and file names; contact sheets sized for an agent's vision; motion views (onion, change maps, compare); scan, tracking and easing fits; agent-friendly output conventions; synthetic clips with exact ground truth.
- [Saccade](https://github.com/gabe-santana/saccade): timestamps from decoded presentation times rather than frame counts; caching by content fingerprint with resumable work; picking frames where the picture changes.
- Reference points for the workspace, logs and diagnostics: VS Code, OBS Studio, Blender, QGIS and Docker Desktop.

## Media

- **Test music** in `engine/tests/data/real-music/`: six excerpts of CC0 recordings from Wikimedia Commons. `music.json` lists each source page, author and checksum.
- **Accuracy clips** (`npm run accuracy:real`, downloaded at run time, not in the repository) and **the screenshots** in `docs/images/`: [Big Buck Bunny](https://peach.blender.org), [Sintel](https://durian.blender.org), [Tears of Steel](https://mango.blender.org) and [Caminandes: Llama Drama](https://www.caminandes.com), © Blender Foundation, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), from Wikimedia Commons. `engine/accuracy/real-video.json` lists the source pages.

## Rendering

Templates are rendered by Aulve's own backend: Electron's Chromium draws each frame of the template's web page, and the engine encodes the frames with PyAV. No other renderer is needed. The render backend is replaceable; [Remotion](https://www.remotion.dev/), which has its own license (a paid license for companies of four or more people), may become an optional backend that users install themselves.
