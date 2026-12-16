<p align="center"><img src="assets/brand/aulve-icon-256.png" width="112" height="112" alt="Aulve logo"></p>

<h1 align="center">Aulve</h1>

<p align="center">在视频上直接“指”出你的意思；AI agent 收到的是结构化的需求包，动手前先把它的理解画回给你看。</p>

<p align="center"><a href="README.md">English</a> · <a href="LICENSE">Apache-2.0</a></p>

![Aulve 工作区：画面上框出一个区域，时间轴上有切点、运动、音频和卡点轨道](docs/images/workspace.zh.webp)

Aulve 是一个和 AI agent 一起做视频、改视频的桌面工作台。不用再用文字描述修改（“0:24 附近的推镜有点快”）：在时间轴上选中那一段，在画面上圈出来，点上关注点，标明“保留”还是“修改”。Aulve 把这些整理成**需求包**，agent 通过 [MCP](https://modelcontextprotocol.io) 读取。agent 写回它的**理解**，Aulve 把它画在同一条时间轴和同一个画面上，你确认或纠正之后它才动手。

不接 AI 也能用：逐帧准确的播放器、标注和分析工具（切点、运动、节拍、卡点、联系表、对比、追踪）都可以单独使用。

> **状态：早期开发。** 下面写到的功能都已实现，测试在 CI 的 Windows、macOS、Linux 上都通过，但日常使用目前只在 Windows 11 上。还没有安装包和发行版，需要从源码构建（见下文）。模板与渲染（M3）正在做：模板的实时预览和参数面板已经能用，也能渲染成 MP4（H.264、AV1）、WebM（VP9）或 ProRes，ProRes 4444 和 WebM 可以带透明背景。作品可以配多条声音（来自项目媒体），渲染时混在一起，默认把响度统一到 −14 LUFS；每次渲染完都会自动检查成品（黑场、响度、声音起点、卡点报告）。作品的每次修改都留在历史里，agent 也能通过 MCP 新建、修改、预览和渲染作品。第一个内置模板「标题动效」已经可以试用：标题和字幕可以逐字、逐词、打字、淡入或擦除入场，默认竖屏 1080×1920。接下来还有两个：产品展示和数据图表动画。版本号是 0.0.x 期间，文件格式可能还会变。

## 工作方式

1. **指出来。** 选一段时间（拖动，或单击后 Shift+单击），在画面上画框、点、箭头或画笔，标“保留”或“修改”，点上关注点（镜头、缓动、配色、节奏……），写一句备注。不同视频的标注之间可以关联：“同一处”“照这个做”“参见”。
2. **需求包。** <kbd>Ctrl</kbd>+<kbd>Enter</kbd> 打开需求包，选区和标注已经放进去了；补上目标和意图，勾选要附带的分析结果。“发送”会写出 `briefs/b-0001.brief.json`，并把一段给 agent 的引导文字复制到剪贴板。
3. **agent 读取**（通过 MCP，或直接读项目文件夹），写回它的理解：一句话总结、落到具体帧上的改动（“24s00f..26s12f 从 1.0× 推近到 1.15×，缓出”）、默认做法、要问你的问题和步骤。
4. **你在时间轴和画面上核对理解**，回答它的问题，然后**确认**或**要求修改**。每一版理解都会保留。
5. agent 动手；做完后由你**标记完成**（只有你能标）。

![需求包和 agent 的理解：总结、落到帧上的改动、默认做法、问题和步骤](docs/images/brief.zh.webp)

## 功能

- **逐帧准确的预览和时间轴。** 每一帧有唯一的地址（`24s06f` 是第 24 秒的第 6 帧），29.97 fps 和可变帧率视频也一样。波形、缩放，吸附切点和节拍。
- **标注**：框、点、箭头、画笔、片段和批注，带“保留 / 修改”、关注点和自定义标签（任何语言）。所有视频的标注在一个列表里，可以搜索和筛选；点一条就跳到那一帧并选中它，可以直接调整。标注之间的关联画成连线。
- **分析**（本机运行的 Python 引擎，按内容缓存结果）：
  - 镜头、硬切、溶解、淡变、闪白，运动强弱；
  - 音频起音、速度、节拍、小节、响度（EBU R128）；
  - 卡点报告：画面事件和声音、节拍之间差几帧；
  - 联系表、onion 叠帧、变化热力图，尺寸按 agent 的视觉输入定；
  - 原片和复刻对比（SSIM、变化区域）；
  - 区域追踪，拟合缓动曲线或弹簧参数；
  - 剪辑风格摘要（镜头长度、转场、切点踩拍比例）。
- **工作区**：项目文件树；视频、需求包、分析结果都能作为标签页打开；分屏把参考片放在你的视频旁边，两边有关联的标注之间画连线。
- **导入**：本地文件，或从链接下载（YouTube、B 站等 yt-dlp 支持的网站；整段分享文字直接粘贴，会自动找出链接）。
- **本地优先。** 视频不离开你的电脑，没有遥测。只有首次准备分析引擎和从链接下载时会联网。日志留在本机；诊断包只在你主动导出、并检查过内容之后才生成。

![分屏：你的视频和参考片并排，“照这个做”的关联从一条时间轴连到另一条](docs/images/split.zh.webp)

## 开始使用

需要 [Node.js](https://nodejs.org) 22.12 或更新（推荐 24）和 [uv](https://docs.astral.sh/uv/)。Python 由 uv 安装。

```sh
git clone https://github.com/Wisper-beep/aulve.git
cd aulve
npm ci
npm run dev                          # 从源码以开发模式运行
```

构建应用（解压即用的文件夹，暂无安装包）：

```sh
npm run fetch-uv -w @aulve/desktop   # 下载随应用打包的 uv
npm run package:dir                  # 输出到 apps/desktop/release/<平台>-unpacked/
```

第一次启动时 Aulve 会准备分析引擎：uv 在应用的用户数据目录里建一个独立的 Python 3.12 环境，装好引擎需要的包。这一步需要联网一次，状态栏显示“分析引擎就绪”即完成。网络慢可以在设置文件里配置 Python 或 PyPI 镜像（`engine.pythonInstallMirror`、`engine.defaultIndex`）。

### 上手

1. 欢迎页点**新建项目**，选一个文件夹：空文件夹，或已经放着视频的文件夹都可以（Aulve 只新增自己的文件，不动你原有的文件）。
2. **导入**视频：直接拖进来，或用媒体栏的“导入”，或“从链接下载”。
3. 边看边标注。快捷键：<kbd>空格</kbd> 播放 · <kbd>←</kbd> <kbd>→</kbd> 逐帧 · <kbd>I</kbd> <kbd>O</kbd> 入点和出点 · 单击后 <kbd>Shift</kbd>+单击 选一段 · <kbd>R</kbd> 框、<kbd>P</kbd> 点、<kbd>A</kbd> 箭头、<kbd>D</kbd> 画笔、<kbd>V</kbd> 选择 · <kbd>M</kbd> 把选区记为标注、<kbd>C</kbd> 在当前帧写批注 · <kbd>[</kbd> <kbd>]</kbd> 上一拍 / 下一拍、<kbd>↑</kbd> <kbd>↓</kbd> 上一个 / 下一个镜头 · <kbd>Ctrl</kbd>+<kbd>\\</kbd> 分屏 · <kbd>Ctrl</kbd>+<kbd>W</kbd> 关闭标签页。
4. 可选：时间轴标题栏的“扫描切点”“分析音频”“检查卡点”；联系表按钮可以看到 agent 会看到的画面。
5. <kbd>Ctrl</kbd>+<kbd>Enter</kbd> 写需求包，交给 agent（见下一节）。

![选区的联系表，按运动挑帧，在标签页中打开](docs/images/contact-sheet.zh.webp)

## 连接 AI agent（MCP）

项目打开时，Aulve 在本机运行一个 MCP 服务：`http://127.0.0.1:47821/mcp`（Streamable HTTP，端口可以改）。它只监听 127.0.0.1，每个请求都要带 Aulve 为你生成的令牌。

**Claude Code**（只需一次）：

1. 点 Aulve 状态栏的 **MCP 127.0.0.1:…**，再点**复制 Claude Code 命令**。
2. 在终端里运行。命令大致如下，令牌是你自己的：

   ```sh
   claude mcp add --transport http --scope user aulve http://127.0.0.1:47821/mcp --header "Authorization: Bearer <令牌>"
   ```

**其他支持 HTTP 服务的 MCP 客户端**：点**复制 JSON 配置**，填进客户端的 MCP 配置：

```json
{
  "mcpServers": {
    "aulve": {
      "type": "http",
      "url": "http://127.0.0.1:47821/mcp",
      "headers": { "Authorization": "Bearer <令牌>" }
    }
  }
}
```

令牌相当于你打开的项目的密码：不要贴进 issue、聊天或共享文件里。

**和 agent 协作**：在 Aulve 里发送需求包，把复制好的引导文字粘贴到 agent 的对话里。agent 读取需求包（`aulve_get_active_brief`），按需查看画面和分析结果，写回理解（`aulve_write_interpretation`）。你在 Aulve 里核对；agent 用 `aulve_get_interpretation_feedback` 读取你的回复。

服务提供 30 个工具：

| 分组 | 工具 |
|---|---|
| 项目与媒体 | `aulve_project_info`、`aulve_list_media`、`aulve_import_media`、`aulve_probe`、`aulve_resolve_address`、`aulve_get_selection` |
| 需求包 | `aulve_list_briefs`、`aulve_get_active_brief`、`aulve_get_brief`、`aulve_write_interpretation`、`aulve_get_interpretation_feedback` |
| 标注 | `aulve_list_annotations`、`aulve_add_annotation`、`aulve_link_annotations` |
| 分析 | `aulve_scan`、`aulve_audio`、`aulve_sync_report`、`aulve_frames`、`aulve_compare`、`aulve_track`、`aulve_edit_style`、`aulve_list_analysis`、`aulve_task_status`、`aulve_cancel_task` |
| 作品（模板） | `aulve_list_templates`、`aulve_get_template_schema`、`aulve_create_piece`、`aulve_set_params`、`aulve_render_preview`、`aulve_render` |

新建作品、改参数和渲染，要等你确认了 agent 对需求包的理解才能做（之前会返回 `E_NOT_CONFIRMED`）；如果你发送需求包时勾了「小改动，不用确认」，发出后就能做。预览几帧不需要确认。作品的每一次修改，不管是你改的、agent 改的还是直接改了文件，都会记成历史里的一步（参数面板的「历史」页），可以比较任意两步，也可以恢复到其中一步。

**不用 MCP 也行。** 项目就是一个普通文件夹。只能读写文件的 agent 读 `briefs/*.brief.json`，写 `interpretations/<编号>.interp.json`；Aulve 会检查这个文件，照样显示出来。确认理解、标记完成只能由你在 Aulve 里操作。

## 项目文件夹

```
my-project/
  aulve.json          项目和媒体列表
  media/              导入的视频（或指向原位置的引用）
  annotations/        每个视频一个文件
  briefs/             b-0001.brief.json ……
  interpretations/    agent 的理解，含各版
  analysis/           分析结果，按内容指纹存放
  refs/ templates/ renders/   模板和渲染用（M3）
  .aulve/             Aulve 自己的状态，包括操作历史
```

全部是 JSON，适合用 git 管理。分享项目文件夹时，操作历史（你和 agent 在这里做过什么，在 `.aulve/` 里）会一起带走；可以在“帮助”菜单里关闭或清除。

## 开发

```sh
npm run typecheck && npm test         # TypeScript 检查和单元测试
npm run test:engine                   # Python 测试（以及 npm run lint:engine）
npm run package:dir && npm run smoke  # 构建，然后跑端到端自检
npm run e2e -w @aulve/desktop         # 端到端测试（Playwright，需先构建）
npm run accuracy                      # 合成素材上的分析准确性报告
npm run accuracy:real                 # ……以及从 Wikimedia Commons 下载的 CC BY 片段
npm run screenshots                   # 本文的截图（先运行 accuracy:real）
```

| 路径 | 内容 |
|---|---|
| `apps/desktop` | Electron 应用（electron-vite、React、Fluent UI v9）和 MCP 服务 |
| `packages/core` | 共享的 TypeScript：数据结构（zod）和帧地址 |
| `engine` | Python 分析引擎（uv 项目），通过 stdio 走 JSON-RPC |
| `spec/frame-address` | TypeScript 和 Python 两套帧地址解析器共用的一致性用例 |
| `docs/images` | 本文的截图 |

用到的库、借鉴的做法、移植的代码和测试素材，以及它们的许可证，见 [THIRD_PARTY.md](THIRD_PARTY.md)。默认依赖都是宽松许可证。

### 帧地址

`08s10f` 是从第 8 秒第一帧开始数的第 10 帧。也可以写 `#250`、`8.33s`、`500ms`、`-1f`、`@cut3+2f`、`2s..<4s:2f`、`m1@08s10f`。秒数来自解码时间戳的真实时间，所以非整数帧率（30000/1001）和可变帧率都没问题。TypeScript 和 Python 两套解析器通过 `spec/frame-address/cases.json` 里的同一组用例。

## 许可证与致谢

Aulve 使用 [Apache-2.0](LICENSE) 许可证。

截图中的画面来自 [Sintel](https://durian.blender.org) 和 [Tears of Steel](https://mango.blender.org)，© Blender Foundation，按 [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) 许可使用。引擎测试用的音乐是 CC0，来源列在 `engine/tests/data/real-music/music.json`。

模板与渲染（M3）用 Aulve 自己的渲染器：模板是一个网页，由 Electron 的 Chromium 逐帧画出，再由引擎用 PyAV 编码。每一帧都等页面确实画到屏幕上才取（画面下方有一行标记，写着正在显示第几次绘制），所以视频里每一帧都在、顺序正确，和预览画的一样。声音由引擎（numpy）混合，用 FFmpeg 的 EBU R128 滤镜测响度，用 FFmpeg 的限幅器把峰值压在 −1 dBTP 以下。默认安装的组件都是宽松许可证，只有 PyAV 安装包里自带的 x264、x265 编码库是 GPL（见 [THIRD_PARTY.md](THIRD_PARTY.md)）。
