<p align="center"><img src="assets/brand/aulve-icon-256.png" width="112" height="112" alt="Aulve logo"></p>

<h1 align="center">Aulve</h1>

<p align="center">Point at what you mean in a video. An AI agent gets it as a structured brief, and shows you what it understood before it acts.</p>

<p align="center"><a href="README.zh-CN.md">中文说明</a> · <a href="LICENSE">Apache-2.0</a></p>

![The Aulve workspace: a region drawn on a frame, the timeline with cuts, motion, audio and sync lanes](docs/images/workspace.en.webp)

Aulve is a desktop workbench for making and revising videos with AI agents. Instead of describing a change in words ("the zoom around 0:24 is a bit fast"), you select the range on the timeline, draw on the frame, tag what you care about and say *keep* or *change*. Aulve turns that into a **brief** that an agent reads over [MCP](https://modelcontextprotocol.io). The agent writes back its **interpretation**, which Aulve draws on the same timeline and frames, so you can confirm or correct it before any work is done.

It is useful without AI as well: the frame-accurate player, the annotations and the analysis tools (cuts, motion, beats, sync, contact sheets, comparison, tracking) work on their own.

> **Status: early development.** What is described here works, and the test suites pass on Windows, macOS and Linux in CI, but day-to-day use so far has been on Windows 11. There are no installers or releases yet: build it from source (below). Templates and rendering (milestone M3) are in progress: templates with a live preview and a parameter panel work, and so does rendering them to MP4 (H.264, AV1), WebM (VP9) or ProRes, with a transparent background in ProRes 4444 and WebM. A piece can have several sounds from the project's media, mixed in when it is rendered and brought to −14 LUFS by default, and every render is checked (black frames, loudness, where the sound starts, the sync report). Every change to a piece is kept in its history, and agents can make, change, preview and render pieces over MCP. The first built-in template, *kinetic title* (titles and captions that come in letter by letter, word by word, typed, faded or wiped, portrait 1080×1920 by default), is ready to try; two more (a product showcase and an animated chart) come next. File formats may still change while the version is 0.0.x.

## How it works

1. **Point.** Select a range (drag, or click and then Shift+click), draw a region, point, arrow or stroke on the frame, mark it *keep* or *change*, tag it (camera, easing, color, timing...) and write a note. Annotations on different videos can be linked: "same shot", "make it like this", "see also".
2. **Brief.** <kbd>Ctrl</kbd>+<kbd>Enter</kbd> opens a brief with the selection and the annotations in it; add the goal and what you want, and pick the analysis results to include. *Send* writes it (`briefs/b-0001.brief.json`) and copies a short hand-off text for the agent.
3. **The agent reads it** over MCP (or straight from the project folder) and writes back what it understood: a summary, concrete elements tied to frames ("push in from 1.0x to 1.15x over 24s00f..26s12f, ease out"), its assumptions, its questions and its plan.
4. **You review the interpretation** on the timeline and the frames, answer its questions, and then **confirm** or **ask for changes**. Every revision is kept.
5. The agent does the work, and you **mark the brief done** (only you can).

![A brief with the agent's interpretation: a summary, elements tied to frames, assumptions, questions and a plan](docs/images/brief.en.webp)

## Features

- **Frame-accurate preview and timeline.** Every frame has one address (`24s06f` is frame 6 of second 24), also in 29.97 fps and variable frame rate video. Waveform, zoom, snapping to cuts and beats.
- **Annotations**: regions, points, arrows, strokes, ranges and notes, with *keep* or *change*, focus tags and your own tags (in any language). One list for all videos, with search and filters; a click jumps to the frame and selects the annotation for editing. Links between annotations are drawn as lines.
- **Analysis**, by a Python engine that runs locally and caches results by content:
  - shots, hard cuts, dissolves, fades and flashes, motion;
  - audio onsets, tempo, beats, bars, loudness (EBU R128);
  - a sync report: picture events against sounds and beats;
  - contact sheets, onion skins and change maps, sized for an agent's vision;
  - comparing an original with a replica (SSIM, changed regions);
  - tracking a region and fitting easings or springs;
  - an edit style summary (shot lengths, transitions, cuts on the beat).
- **Workspace**: the project's file tree; tabs for videos, briefs and results; a split view to put a reference beside your work, with lines between linked annotations of the two.
- **Import** from files, or from a link (YouTube, Bilibili and the other sites yt-dlp supports; paste a whole share text and the link is found).
- **Local-first.** Videos never leave your machine and there is no telemetry. The network is used only to set up the analysis engine once and for link downloads. Logs stay on your machine; a diagnostics package is exported only when you ask, after you have reviewed what is in it.

![Split view: the work beside a reference, a "make it like" link drawn from one timeline to the other](docs/images/split.en.webp)

## Getting started

You need [Node.js](https://nodejs.org) 22.12 or newer (24 recommended) and [uv](https://docs.astral.sh/uv/). Python is installed by uv.

```sh
git clone https://github.com/Wisper-beep/aulve.git
cd aulve
npm ci
npm run dev                          # run from source in development mode
```

To build the app (an unpacked folder; there is no installer yet):

```sh
npm run fetch-uv -w @aulve/desktop   # the uv binary bundled with the app
npm run package:dir                  # apps/desktop/release/<platform>-unpacked/
```

On first start Aulve sets up its analysis engine: uv creates a private Python 3.12 environment in the app's user data folder and installs the engine's packages. This needs a network connection once; the status bar shows "Engine ready" when it is done. On a slow connection you can set a Python or PyPI mirror (`engine.pythonInstallMirror`, `engine.defaultIndex` in the settings file).

### First steps

1. On the welcome page, **New project**, and choose a folder: an empty one, or one that already holds your videos (Aulve only adds its own files and leaves yours alone).
2. **Import** videos: drag them in, use *Import* in the media panel, or *Download from a link*.
3. Watch and mark up. Keys: <kbd>Space</kbd> play · <kbd>←</kbd> <kbd>→</kbd> one frame · <kbd>I</kbd> <kbd>O</kbd> in and out · click, then <kbd>Shift</kbd>+click, to select a range · <kbd>R</kbd> region, <kbd>P</kbd> point, <kbd>A</kbd> arrow, <kbd>D</kbd> stroke, <kbd>V</kbd> select · <kbd>M</kbd> annotate the selection, <kbd>C</kbd> a note on this frame · <kbd>[</kbd> <kbd>]</kbd> previous or next beat, <kbd>↑</kbd> <kbd>↓</kbd> previous or next shot · <kbd>Ctrl</kbd>+<kbd>\\</kbd> split view · <kbd>Ctrl</kbd>+<kbd>W</kbd> close the tab.
4. Optional: *Scan cuts*, *Analyze audio* and *Check sync* on the timeline's header; the contact sheet button shows what an agent would see.
5. <kbd>Ctrl</kbd>+<kbd>Enter</kbd> to write the brief and send it to your agent (next section).

![A contact sheet of the selected range, picked by motion, open in a tab](docs/images/contact-sheet.en.webp)

## Connecting an AI agent (MCP)

While a project is open, Aulve runs an MCP server on your machine at `http://127.0.0.1:47821/mcp` (Streamable HTTP; the port can be changed). It listens on 127.0.0.1 only, and every request needs the token Aulve generated for you.

**Claude Code**, once:

1. In Aulve's status bar click **MCP 127.0.0.1:…**, then **Copy Claude Code command**.
2. Run it in a terminal. It looks like this, with your own token:

   ```sh
   claude mcp add --transport http --scope user aulve http://127.0.0.1:47821/mcp --header "Authorization: Bearer <token>"
   ```

**Other MCP clients** that support HTTP servers: **Copy JSON settings** and put it in the client's MCP configuration:

```json
{
  "mcpServers": {
    "aulve": {
      "type": "http",
      "url": "http://127.0.0.1:47821/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

The token works like a password to your open project: do not paste it into issues, chats or shared files.

**Working with the agent.** Send a brief from Aulve, then paste the hand-off text it copied into your agent's chat. The agent reads the brief (`aulve_get_active_brief`), looks at the frames and analysis it needs, and writes its interpretation (`aulve_write_interpretation`). You review it in Aulve; the agent reads your answer with `aulve_get_interpretation_feedback`.

The server has 30 tools:

| Group | Tools |
|---|---|
| Project and media | `aulve_project_info`, `aulve_list_media`, `aulve_import_media`, `aulve_probe`, `aulve_resolve_address`, `aulve_get_selection` |
| Briefs | `aulve_list_briefs`, `aulve_get_active_brief`, `aulve_get_brief`, `aulve_write_interpretation`, `aulve_get_interpretation_feedback` |
| Annotations | `aulve_list_annotations`, `aulve_add_annotation`, `aulve_link_annotations` |
| Analysis | `aulve_scan`, `aulve_audio`, `aulve_sync_report`, `aulve_frames`, `aulve_compare`, `aulve_track`, `aulve_edit_style`, `aulve_list_analysis`, `aulve_task_status`, `aulve_cancel_task` |
| Pieces (templates) | `aulve_list_templates`, `aulve_get_template_schema`, `aulve_create_piece`, `aulve_set_params`, `aulve_render_preview`, `aulve_render` |

Making a piece, changing its values and rendering it wait until you have confirmed the agent's interpretation of the brief (`E_NOT_CONFIRMED` until then), unless you sent the brief ticked "A small change: no need to confirm". A preview of a few frames needs no confirmation. Every change to a piece, by you, the agent or an edit of its files, is a step in its history (the History tab of the parameter panel), where you can compare any two steps and go back to one.

**Without MCP.** A project is a plain folder. An agent that can only read and write files reads `briefs/*.brief.json` and writes `interpretations/<id>.interp.json`; Aulve checks the file and shows it the same way. Only you confirm an interpretation or mark a brief done, in Aulve.

## A project folder

```
my-project/
  aulve.json          the project and its media
  media/              imported videos (or references to where they are)
  annotations/        one file per video
  briefs/             b-0001.brief.json, ...
  interpretations/    the agent's interpretations, with their revisions
  analysis/           analysis results, by content fingerprint
  refs/ templates/ renders/   for templates and rendering (M3)
  .aulve/             Aulve's own state, including the activity history
```

Everything is JSON and works well with git. If you share a project folder, its activity history (what you and the agent did, in `.aulve/`) goes with it; you can turn it off or clear it in the Help menu.

## Development

```sh
npm run typecheck && npm test         # TypeScript checks and unit tests
npm run test:engine                   # Python tests (and npm run lint:engine)
npm run package:dir && npm run smoke  # build, then an end-to-end smoke test
npm run e2e -w @aulve/desktop         # end-to-end tests (Playwright, after a build)
npm run accuracy                      # analysis accuracy on synthetic clips
npm run accuracy:real                 # ... on CC BY clips downloaded from Wikimedia Commons
npm run screenshots                   # the pictures in this README (after accuracy:real)
```

| Path | What |
|---|---|
| `apps/desktop` | Electron app (electron-vite, React, Fluent UI v9) and the MCP server |
| `packages/core` | Shared TypeScript: schemas (zod) and frame addresses |
| `engine` | Python analysis engine (uv project), JSON-RPC over stdio |
| `spec/frame-address` | Conformance cases shared by the TypeScript and Python address parsers |
| `docs/images` | The pictures in this README |

Libraries, borrowed ideas, ported code and test media, with their licenses, are listed in [THIRD_PARTY.md](THIRD_PARTY.md). Default dependencies have permissive licenses.

### Frame addresses

`08s10f` is frame 10 counted from the first frame of second 8. Also accepted: `#250`, `8.33s`, `500ms`, `-1f`, `@cut3+2f`, `2s..<4s:2f`, `m1@08s10f`. Seconds are real time from decoded timestamps, so non-integer (30000/1001) and variable frame rates work. Both parsers (TypeScript and Python) pass the same cases in `spec/frame-address/cases.json`.

## License and credits

Aulve is licensed under [Apache-2.0](LICENSE).

The screenshots show [Sintel](https://durian.blender.org) and [Tears of Steel](https://mango.blender.org), © Blender Foundation, licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). The music in the engine's tests is CC0; its sources are listed in `engine/tests/data/real-music/music.json`.

Templates and rendering (M3) use Aulve's own renderer: the template is a web page, Electron's Chromium draws it frame by frame and the engine encodes the frames with PyAV. Each frame is taken only once the page shows it on screen (a marker row below the frame says which drawing is showing), so the video has every frame, in order, as the preview draws it. The sound is mixed by the engine (numpy), measured with FFmpeg's EBU R128 filter and kept under −1 dBTP with FFmpeg's limiter. Everything in the default install has a permissive license, apart from the x264 and x265 encoders inside PyAV's wheels (see [THIRD_PARTY.md](THIRD_PARTY.md)).
