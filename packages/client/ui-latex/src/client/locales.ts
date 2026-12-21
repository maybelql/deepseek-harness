/** Locale dictionaries for the LaTeX workspace tab and plugin settings card. */

import type { SettingsFormLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Namespace registered into `ctx.locale`. */
export const NS = 'latex'

/** All translation keys owned by `@deepseek-ai/dsh-client-ui-latex`. */
export type LatexLocaleKey =
  | 'tab.title'
  | 'guide.title'
  | 'guide.description'
  | 'settings.title'
  | 'settings.description'
  | 'settings.texBinDir'
  | 'settings.texBinDirHint'
  | 'settings.compiler'
  | 'settings.compilerHint'
  | 'settings.projectDir'
  | 'settings.projectDirHint'
  | 'settings.mainFile'
  | 'settings.mainFileHint'
  | 'settings.outputDir'
  | 'settings.outputDirHint'
  | 'settings.timeoutMs'
  | 'settings.timeoutMsHint'
  | 'settings.overridden'
  | 'settings.reset'
  | 'settings.readOnly'
  | 'settings.unavailable'
  | 'settings.save'
  | 'settings.saving'
  | 'settings.saveFailed'
  | 'settings.invalidNumber'
  | 'toolbar.compiler'
  | 'toolbar.save'
  | 'toolbar.saving'
  | 'toolbar.compile'
  | 'toolbar.compiling'
  | 'toolbar.viewPdf'
  | 'toolbar.clean'
  | 'toolbar.paths'
  | 'toolbar.refresh'
  | 'status.ready'
  | 'status.missing'
  | 'status.loading'
  | 'paths.texBinDir'
  | 'paths.texBinDirPlaceholder'
  | 'paths.projectDir'
  | 'paths.projectDirPlaceholder'
  | 'paths.mainFile'
  | 'paths.mainFilePlaceholder'
  | 'paths.outputDir'
  | 'paths.outputDirPlaceholder'
  | 'paths.runBibtex'
  | 'paths.apply'
  | 'editor.fileLabel'
  | 'editor.noFiles'
  | 'editor.placeholder'
  | 'editor.unsaved'
  | 'editor.saved'
  | 'output.diagnostics'
  | 'output.rawLog'
  | 'output.noDiagnostics'
  | 'output.compileOk'
  | 'output.compileFailed'
  | 'output.errors'
  | 'output.warnings'
  | 'output.cleaned'
  | 'preview.title'
  | 'preview.close'
  | 'preview.loading'

/** English dictionary (canonical key set). */
export const en: Record<LatexLocaleKey, string> = {
  'tab.title': 'LaTeX',
  'guide.title': 'LaTeX workspace',
  'guide.description': 'Configure TeX paths, edit .tex sources, compile to PDF, and inspect diagnostics.',
  'settings.title': 'LaTeX',
  'settings.description': 'Configure TeX toolchain binary path, default compiler, project path, and output directory.',
  'settings.texBinDir': 'TeX toolchain bin directory',
  'settings.texBinDirHint': 'Path containing xelatex/pdflatex/latexmk (leave blank to auto-detect TeX Live, MiKTeX, or PATH).',
  'settings.compiler': 'Default compiler',
  'settings.compilerHint': 'One of: xelatex, pdflatex, lualatex, latexmk, tectonic.',
  'settings.projectDir': 'Default project directory',
  'settings.projectDirHint': 'Leave blank to follow the active session workspace.',
  'settings.mainFile': 'Default main .tex file',
  'settings.mainFileHint': 'Relative to project directory or absolute; leave blank to auto-detect.',
  'settings.outputDir': 'Build output directory',
  'settings.outputDirHint': 'Directory for PDF and auxiliary files (relative to project directory or absolute, e.g. build).',
  'settings.timeoutMs': 'Compile timeout (ms)',
  'settings.timeoutMsHint': 'Maximum time a compilation run may take before being terminated.',
  'settings.overridden': 'Overridden',
  'settings.reset': 'Reset to default',
  'settings.readOnly': 'This deployment stores settings read-only.',
  'settings.unavailable': 'This plugin is not loaded, so it cannot be configured right now.',
  'settings.save': 'Save',
  'settings.saving': 'Saving…',
  'settings.saveFailed': 'The deployment did not accept these values; they were left for you to correct.',
  'settings.invalidNumber': 'Enter a number, or leave blank to use the default.',
  'toolbar.compiler': 'Compiler',
  'toolbar.save': 'Save',
  'toolbar.saving': 'Saving…',
  'toolbar.compile': 'Compile',
  'toolbar.compiling': 'Compiling…',
  'toolbar.viewPdf': 'View PDF',
  'toolbar.clean': 'Clean',
  'toolbar.paths': 'Paths',
  'toolbar.refresh': 'Refresh',
  'status.ready': 'TeX ready',
  'status.missing': 'TeX not found',
  'status.loading': 'Loading…',
  'paths.texBinDir': 'TeX bin dir',
  'paths.texBinDirPlaceholder': 'Auto-detected (e.g. D:\\texlive\\2025\\bin\\windows)',
  'paths.projectDir': 'Project dir',
  'paths.projectDirPlaceholder': 'Current session workspace',
  'paths.mainFile': 'Main .tex',
  'paths.mainFilePlaceholder': 'Auto-detect (e.g. main.tex)',
  'paths.outputDir': 'Output dir',
  'paths.outputDirPlaceholder': 'build',
  'paths.runBibtex': 'Run BibTeX / Biber',
  'paths.apply': 'Apply & reload',
  'editor.fileLabel': 'File',
  'editor.noFiles': 'No .tex / .bib files found in project directory.',
  'editor.placeholder': 'Select a .tex file to edit…',
  'editor.unsaved': 'Unsaved',
  'editor.saved': 'Saved',
  'output.diagnostics': 'Diagnostics',
  'output.rawLog': 'Raw log',
  'output.noDiagnostics': 'No errors or warnings.',
  'output.compileOk': 'Compiled',
  'output.compileFailed': 'Compile failed',
  'output.errors': 'Errors',
  'output.warnings': 'Warnings',
  'output.cleaned': 'Cleaned auxiliary files',
  'preview.title': 'PDF preview',
  'preview.close': 'Close preview',
  'preview.loading': 'Loading PDF…',
}

/** Simplified Chinese dictionary. */
export const zh: Record<LatexLocaleKey, string> = {
  'tab.title': 'LaTeX',
  'guide.title': 'LaTeX 工作台',
  'guide.description': '配置 TeX 路径、编辑 .tex 源码、一键编译生成 PDF 并排查报错。',
  'settings.title': 'LaTeX',
  'settings.description': '配置 TeX 工具链 bin 目录、默认编译器、项目路径与输出目录。',
  'settings.texBinDir': 'TeX 工具链 bin 目录',
  'settings.texBinDirHint': '包含 xelatex/pdflatex/latexmk 的目录（留空则自动探测 TeX Live、MiKTeX 或 PATH）。',
  'settings.compiler': '默认编译器',
  'settings.compilerHint': '可选值：xelatex、pdflatex、lualatex、latexmk、tectonic。',
  'settings.projectDir': '默认项目目录',
  'settings.projectDirHint': '留空则默认跟随当前会话工作区。',
  'settings.mainFile': '默认主 .tex 文件',
  'settings.mainFileHint': '相对项目目录或绝对路径；留空则自动探测。',
  'settings.outputDir': '编译输出目录',
  'settings.outputDirHint': '存放生成 PDF 与辅助文件的目录（相对项目目录或绝对路径，如 build）。',
  'settings.timeoutMs': '编译超时（毫秒）',
  'settings.timeoutMsHint': '单次编译最长允许耗时，超时后自动终止。',
  'settings.overridden': '已覆盖',
  'settings.reset': '恢复默认',
  'settings.readOnly': '本部署的设置为只读。',
  'settings.unavailable': '该插件当前未加载，暂时无法配置。',
  'settings.save': '保存',
  'settings.saving': '保存中…',
  'settings.saveFailed': '本部署未接受这些配置值，请修正后重试。',
  'settings.invalidNumber': '请填写数字，或留空使用默认值。',
  'toolbar.compiler': '编译器',
  'toolbar.save': '保存',
  'toolbar.saving': '保存中…',
  'toolbar.compile': '编译',
  'toolbar.compiling': '编译中…',
  'toolbar.viewPdf': '查看 PDF',
  'toolbar.clean': '清理缓存',
  'toolbar.paths': '路径配置',
  'toolbar.refresh': '刷新',
  'status.ready': 'TeX 就绪',
  'status.missing': '未找到 TeX',
  'status.loading': '加载中…',
  'paths.texBinDir': 'TeX bin 目录',
  'paths.texBinDirPlaceholder': '自动探测（如 D:\\texlive\\2025\\bin\\windows）',
  'paths.projectDir': '项目目录',
  'paths.projectDirPlaceholder': '默认当前会话工作区',
  'paths.mainFile': '主 .tex 文件',
  'paths.mainFilePlaceholder': '自动探测（如 main.tex）',
  'paths.outputDir': '输出目录',
  'paths.outputDirPlaceholder': 'build',
  'paths.runBibtex': '运行 BibTeX / Biber',
  'paths.apply': '应用并刷新',
  'editor.fileLabel': '文件',
  'editor.noFiles': '项目目录中未找到 .tex / .bib 文件。',
  'editor.placeholder': '请选择一个 .tex 文件进行编辑…',
  'editor.unsaved': '未保存',
  'editor.saved': '已保存',
  'output.diagnostics': '错误与警告',
  'output.rawLog': '完整日志',
  'output.noDiagnostics': '无错误或警告。',
  'output.compileOk': '编译成功',
  'output.compileFailed': '编译失败',
  'output.errors': '错误',
  'output.warnings': '警告',
  'output.cleaned': '已清理辅助文件',
  'preview.title': 'PDF 预览',
  'preview.close': '关闭预览',
  'preview.loading': '正在加载 PDF…',
}

/** Build the labels object consumed by `SettingsForm`. */
export function formLabels(t: (key: LatexLocaleKey) => string): SettingsFormLabels {
  return {
    unavailable: t('settings.unavailable'),
    readOnly: t('settings.readOnly'),
    saveFailed: t('settings.saveFailed'),
    save: t('settings.save'),
    saving: t('settings.saving'),
  }
}

/** Japanese dictionary. */
export const ja = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'LaTeX ワークスペース', 'toolbar.save': '保存', 'toolbar.compile': 'コンパイル', 'toolbar.viewPdf': 'PDF を表示', 'toolbar.clean': 'クリーン', 'toolbar.paths': 'パス設定' } satisfies Record<LatexLocaleKey, string>

/** Spanish dictionary. */
export const es = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'Espacio LaTeX', 'toolbar.save': 'Guardar', 'toolbar.compile': 'Compilar', 'toolbar.viewPdf': 'Ver PDF', 'toolbar.clean': 'Limpiar', 'toolbar.paths': 'Rutas' } satisfies Record<LatexLocaleKey, string>

/** French dictionary. */
export const fr = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'Espace LaTeX', 'toolbar.save': 'Enregistrer', 'toolbar.compile': 'Compiler', 'toolbar.viewPdf': 'Voir PDF', 'toolbar.clean': 'Nettoyer', 'toolbar.paths': 'Chemins' } satisfies Record<LatexLocaleKey, string>

/** German dictionary. */
export const de = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'LaTeX-Arbeitsbereich', 'toolbar.save': 'Speichern', 'toolbar.compile': 'Kompilieren', 'toolbar.viewPdf': 'PDF anzeigen', 'toolbar.clean': 'Bereinigen', 'toolbar.paths': 'Pfade' } satisfies Record<LatexLocaleKey, string>

/** Russian dictionary. */
export const ru = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'Рабочая область LaTeX', 'toolbar.save': 'Сохранить', 'toolbar.compile': 'Скомпилировать', 'toolbar.viewPdf': 'Открыть PDF', 'toolbar.clean': 'Очистить', 'toolbar.paths': 'Пути' } satisfies Record<LatexLocaleKey, string>

/** Portuguese dictionary. */
export const pt = { ...en, 'tab.title': 'LaTeX', 'guide.title': 'Espaço LaTeX', 'toolbar.save': 'Salvar', 'toolbar.compile': 'Compilar', 'toolbar.viewPdf': 'Ver PDF', 'toolbar.clean': 'Limpar', 'toolbar.paths': 'Caminhos' } satisfies Record<LatexLocaleKey, string>
