<p align="center"><img src="assets/brand/aulve-icon-256.png" width="128" height="128" alt="Aulve logo"></p>

# Aulve

[中文说明](README.zh-CN.md)

Aulve is a desktop workbench for making videos with AI agents. You point at what you mean: select a range on the timeline, circle something on a frame, tag what you care about (camera, easing, color, timing...), pick between versions. Aulve turns that into a structured **brief** an agent can act on over [MCP](https://modelcontextprotocol.io). Before the agent acts, its **interpretation** is drawn back on the video so you can confirm or correct it.

It is useful without AI (timeline, analysis, templates, rendering) and stronger with an AI harness such as Claude Code.

> **Status: early development (M1 in progress).** The app creates and opens projects, boots its Python analysis engine, imports video, previews it frame by frame and shows a timeline with waveform and frame-snapped selection. Annotation, briefs, the MCP server, analysis and templates are next. Nothing here is ready for real use yet.

## Design

- [docs/01-DESIGN.md](docs/01-DESIGN.md): design (Chinese)
- [docs/02-REFERENCES.md](docs/02-REFERENCES.md): borrowed ideas, libraries and licenses (Chinese)

Principles: local-first and offline by default; a project is a plain folder of files (git-friendly) that people and agents edit together; analysis is deterministic; recommended workflows are suggestions, not gates.

## Repository layout

| Path | What |
|---|---|
| `apps/desktop` | Electron app (electron-vite, React, Fluent UI v9) |
| `packages/core` | Shared TypeScript: schemas (zod) and frame addresses; no Node or Electron imports |
| `engine` | Python analysis engine (uv project), JSON-RPC 2.0 over stdio |
| `spec/frame-address` | Conformance cases shared by the TypeScript and Python frame address parsers |

## Development

Requirements: Node.js 22.12+ (24 recommended), [uv](https://docs.astral.sh/uv/). Python is installed by uv.

```sh
npm ci
npm run dev                          # start the app in development mode
npm run typecheck && npm test        # TypeScript checks and tests
npm run test:engine                  # Python tests
npm run lint:engine                  # ruff
npm run fetch-uv -w @aulve/desktop   # download the uv binary bundled with the app
npm run package:dir                  # unpacked build in apps/desktop/release
npm run smoke                        # after a build: end-to-end smoke test, writes smoke-output/
```

On first start the app runs `uv sync` to create a private Python environment in the user data folder (uv downloads Python 3.12 if needed).

## Frame addresses

Every frame has one canonical address, used in the UI, in JSON and in file names: `08s10f` is frame 10 counted from the first frame of second 8. Also accepted: `#250`, `8.33s`, `500ms`, `-1f`, `@cut3+2f`, `2s..<4s:2f`, `m1@08s10f`. Seconds are real time from decoded timestamps, so non-integer (30000/1001) and variable frame rates work. See section 6.1 of the design document.

## License

[Apache-2.0](LICENSE). Rendering will use [Remotion](https://www.remotion.dev/) as the first backend; Remotion has its own license, which requires a paid license for some companies. The render backend is replaceable.
