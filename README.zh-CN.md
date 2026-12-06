<p align="center"><img src="assets/brand/aulve-icon-256.png" width="128" height="128" alt="Aulve logo"></p>

# Aulve

[English](README.md)

Aulve 是一个和 AI agent 一起做视频的桌面工作台。你直接把意思“指”出来：在时间轴上框选一段、在画面上圈出一个元素、点选关注点（镜头、缓动、配色、节奏……）、在几个版本里选一个。Aulve 把这些操作整理成结构化的**需求包**，通过 [MCP](https://modelcontextprotocol.io) 交给 agent；agent 动手前，它的**理解**会画回到视频上，由你确认或修改。

不接 AI 也能用（时间轴、分析、模板、渲染）；接上 Claude Code 等 AI harness 更强。

> **状态：早期开发（M1 进行中）。** 应用可以新建和打开项目、启动 Python 分析引擎、导入视频、逐帧预览，时间轴上有波形并能按帧框选。标注、需求包、MCP 服务、分析和模板在后续步骤中实现，目前还不能用于实际工作。

## 设计文档

- [docs/01-DESIGN.md](docs/01-DESIGN.md)：设计文档
- [docs/02-REFERENCES.md](docs/02-REFERENCES.md)：借鉴思路、基础库与许可证

原则：本地优先、默认离线；项目就是普通文件夹，人和 agent 编辑同一份文件，适合 git 管理；分析结果是确定性的；推荐流程只是建议，不是关卡。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `apps/desktop` | Electron 应用（electron-vite、React、Fluent UI v9） |
| `packages/core` | 共享 TypeScript 代码：schema（zod）和帧地址，不依赖 Node 或 Electron |
| `engine` | Python 分析引擎（uv 项目），通过 stdio 上的 JSON-RPC 2.0 通信 |
| `spec/frame-address` | TS 与 Python 帧地址解析器共用的测试用例 |

## 开发

需要 Node.js 22.12+（推荐 24）和 [uv](https://docs.astral.sh/uv/)，Python 由 uv 安装。

```sh
npm ci
npm run dev                          # 开发模式启动应用
npm run typecheck && npm test        # TS 类型检查和测试
npm run test:engine                  # Python 测试
npm run lint:engine                  # ruff
npm run fetch-uv -w @aulve/desktop   # 下载随应用分发的 uv
npm run package:dir                  # 打包成目录，输出到 apps/desktop/release
npm run smoke                        # 构建后运行端到端冒烟测试，输出到 smoke-output/
```

应用首次启动时运行 `uv sync`，在用户数据目录中创建独立的 Python 环境（需要时由 uv 下载 Python 3.12）。

## 帧地址

每一帧都有唯一的规范写法，界面、JSON 和文件名里都用它：`08s10f` 表示第 8 秒开始后的第 10 帧。也接受 `#250`、`8.33s`、`500ms`、`-1f`、`@cut3+2f`、`2s..<4s:2f`、`m1@08s10f` 等写法。“秒”是按解码时间戳计算的真实时间，所以非整数帧率（30000/1001）和可变帧率素材都适用。详见设计文档 §6.1。

## 许可证

[Apache-2.0](LICENSE)。渲染的第一个后端将使用 [Remotion](https://www.remotion.dev/)，它有自己的许可证，一定规模以上的公司需要购买授权；渲染后端可以替换。
