import { createContext, useContext } from 'react';
import type { EnginePhase, Language } from '../../shared/api';

const en = {
  'app.tagline': 'Turn what you point at into briefs an agent can act on.',
  'cmd.newProject': 'New project',
  'cmd.openProject': 'Open project',
  'cmd.sendToAgent': 'Send to agent',
  'cmd.render': 'Render',
  'cmd.language': '中文',
  'cmd.themeDark': 'Dark theme',
  'cmd.themeLight': 'Light theme',
  'cmd.comingIn': 'Coming in {milestone}',
  'nav.media': 'Media',
  'nav.briefs': 'Briefs',
  'nav.templates': 'Templates',
  'nav.references': 'References',
  'nav.analysis': 'Analysis',
  'welcome.title': 'Welcome to Aulve',
  'welcome.body': 'A project is a plain folder: media, briefs, annotations and templates as files you can put in git. Create one in an empty folder, or open an existing one.',
  'welcome.recent': 'Recent projects',
  'welcome.noRecent': 'No recent projects yet.',
  'welcome.forget': 'Remove from list',
  'preview.title': 'Preview',
  'preview.placeholder': 'Frame-accurate preview, on-frame annotations and the agent overlay arrive in M1.',
  'timeline.title': 'Timeline',
  'timeline.placeholder': 'Waveform, range selection, cut and beat markers arrive in M1.',
  'inspector.project': 'Project',
  'inspector.name': 'Name',
  'inspector.folder': 'Folder',
  'inspector.created': 'Created',
  'inspector.schema': 'Schema',
  'inspector.backend': 'Render backend',
  'inspector.reveal': 'Show in folder',
  'inspector.noProject': 'No project open.',
  'engine.title': 'Analysis engine',
  'engine.restart': 'Restart',
  'engine.log': 'Engine log',
  'engine.python': 'Python',
  'engine.version': 'Engine',
  'engine.startup': 'Startup',
  'engine.firstRun': 'The first start downloads Python and can take a few minutes.',
  'status.mcp': 'MCP: not started (M1)',
  'error.title': 'Something went wrong',
  'error.dismiss': 'Dismiss',
  'phase.idle': 'Engine not started',
  'phase.locating-uv': 'Looking for uv',
  'phase.preparing': 'Preparing the Python environment',
  'phase.starting': 'Starting the engine',
  'phase.ready': 'Engine ready',
  'phase.error': 'Engine error',
  'phase.stopped': 'Engine stopped',
} as const;

export type MessageKey = keyof typeof en;

const zh: Record<MessageKey, string> = {
  'app.tagline': '把你指出来的东西，变成 agent 能执行的需求包。',
  'cmd.newProject': '新建项目',
  'cmd.openProject': '打开项目',
  'cmd.sendToAgent': '交给 agent',
  'cmd.render': '渲染',
  'cmd.language': 'English',
  'cmd.themeDark': '暗色主题',
  'cmd.themeLight': '亮色主题',
  'cmd.comingIn': '{milestone} 提供',
  'nav.media': '媒体',
  'nav.briefs': '需求包',
  'nav.templates': '模板',
  'nav.references': '参考仓库',
  'nav.analysis': '分析',
  'welcome.title': '欢迎使用 Aulve',
  'welcome.body': '项目就是一个普通文件夹：媒体、需求包、标注和模板都是可以放进 git 的文件。在空文件夹里新建项目，或打开已有的项目。',
  'welcome.recent': '最近的项目',
  'welcome.noRecent': '还没有最近的项目。',
  'welcome.forget': '从列表中移除',
  'preview.title': '预览',
  'preview.placeholder': '逐帧精确预览、画面标注和 agent 理解叠加层将在 M1 提供。',
  'timeline.title': '时间轴',
  'timeline.placeholder': '波形、片段框选、切点和节拍标记将在 M1 提供。',
  'inspector.project': '项目',
  'inspector.name': '名称',
  'inspector.folder': '文件夹',
  'inspector.created': '创建时间',
  'inspector.schema': '格式版本',
  'inspector.backend': '渲染后端',
  'inspector.reveal': '在文件夹中显示',
  'inspector.noProject': '尚未打开项目。',
  'engine.title': '分析引擎',
  'engine.restart': '重启',
  'engine.log': '引擎日志',
  'engine.python': 'Python',
  'engine.version': '引擎',
  'engine.startup': '启动耗时',
  'engine.firstRun': '首次启动会下载 Python，可能需要几分钟。',
  'status.mcp': 'MCP：未启动（M1）',
  'error.title': '出错了',
  'error.dismiss': '关闭',
  'phase.idle': '引擎未启动',
  'phase.locating-uv': '正在查找 uv',
  'phase.preparing': '正在准备 Python 环境',
  'phase.starting': '正在启动引擎',
  'phase.ready': '分析引擎就绪',
  'phase.error': '分析引擎出错',
  'phase.stopped': '分析引擎已停止',
};

const messages: Record<Language, Record<MessageKey, string>> = { en, 'zh-CN': zh };

export type Translate = (key: MessageKey, vars?: Record<string, string>) => string;

export function translator(language: Language): Translate {
  const table = messages[language];
  return (key, vars) => {
    let text = table[key] ?? en[key];
    if (vars) for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, v);
    return text;
  };
}

export const phaseKey = (phase: EnginePhase): MessageKey => `phase.${phase}`;

export const I18nContext = createContext<{ language: Language; t: Translate }>({ language: 'en', t: translator('en') });

export const useI18n = () => useContext(I18nContext);
