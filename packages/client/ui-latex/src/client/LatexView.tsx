/**
 * Right-Sidebar LaTeX workspace view: configurable paths, source editor with
 * line numbers and diagnostic jump-to-line, one-click compile, and PDF preview.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { LatexCompiler } from '@deepseek-ai/dsh-latex-kit/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { LatexPathOverrides, LatexWorkspaceState } from './latex-store.ts'
import styles from './LatexView.module.css'

const COMPILERS: readonly LatexCompiler[] = ['xelatex', 'pdflatex', 'lualatex', 'latexmk', 'tectonic']

/** Injected face for the LaTeX workspace tab. */
export interface LatexInjected {
  readonly hooks: {
    readonly latex: SnapshotStore<LatexWorkspaceState>
  }
  readonly refresh: (useOverrides?: boolean) => Promise<void>
  readonly setOverrides: (patch: Partial<LatexPathOverrides>) => void
  readonly openFile: (path: string) => Promise<void>
  readonly setContent: (content: string) => void
  readonly saveFile: () => Promise<boolean>
  readonly compile: () => Promise<void>
  readonly viewPdf: () => Promise<void>
  readonly closeEmbeddedPdf: () => void
  readonly clean: () => Promise<void>
  readonly jumpToDiagnostic: (file: string | null, line: number | null) => Promise<void>
}

/** Props bound by the right-Sidebar tab slot renderer. */
export type LatexViewProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'latex'>
  & InjectFace<LatexInjected>

/**
 * Render the LaTeX workspace inside the right Sidebar.
 * @param props - slot props, locale translator, state hook, and controller actions.
 * @returns the LaTeX workspace React element.
 */
export function LatexView(props: LatexViewProps) {
  const {
    t,
    refresh,
    setOverrides,
    openFile,
    setContent,
    saveFile,
    compile,
    viewPdf,
    closeEmbeddedPdf,
    clean,
    jumpToDiagnostic,
  } = props

  const state = props.useLatex(snapshot => snapshot)
  const [showPaths, setShowPaths] = useState(false)
  const [outputTab, setOutputTab] = useState<'diagnostics' | 'log'>('diagnostics')

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!state.initialized) {
      void refresh(false)
    }
  }, [state.initialized, refresh])

  useEffect(() => {
    const target = state.jumpTarget
    const el = textareaRef.current
    if (!target || !el) return
    const lines = state.content.split('\n')
    const targetIdx = Math.max(0, Math.min(target.line - 1, lines.length - 1))
    let offset = 0
    for (let i = 0; i < targetIdx; i += 1) {
      offset += (lines[i]?.length ?? 0) + 1
    }
    el.focus()
    el.setSelectionRange(offset, offset + (lines[targetIdx]?.length ?? 0))
    const approxLineHeight = 18
    el.scrollTop = Math.max(0, targetIdx * approxLineHeight - el.clientHeight / 3)
    if (gutterRef.current) gutterRef.current.scrollTop = el.scrollTop
  }, [state.jumpTarget, state.content])

  const lineNumbers = useMemo(() => {
    const count = Math.max(1, state.content.split('\n').length)
    return Array.from({ length: count }, (_, i) => i + 1)
  }, [state.content])

  const handleScroll = useCallback(() => {
    if (textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop
    }
  }, [])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault()
      void saveFile()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      void compile()
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      const el = event.currentTarget
      const start = el.selectionStart
      const end = el.selectionEnd
      const next = `${state.content.slice(0, start)}  ${state.content.slice(end)}`
      setContent(next)
      requestAnimationFrame(() => {
        el.selectionStart = start + 2
        el.selectionEnd = start + 2
      })
    }
  }, [saveFile, compile, state.content, setContent])

  const isCompiling = state.busy.includes('compile')
  const isSaving = state.busy.includes('save')
  const isLoading = state.busy.includes('load')
  const isCleaning = state.busy.includes('clean')
  const canViewPdf = Boolean(state.lastCompile?.pdfExists || state.status?.pdfExists)
  const toolchainReady = state.status?.toolchain.available ?? false
  const detectedBin = state.status?.toolchain.texBinDir ?? ''

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <span
          className={`${styles.statusBadge} ${toolchainReady ? styles.statusReady : styles.statusMissing}`}
          title={detectedBin || undefined}
        >
          {isLoading && !state.initialized
            ? t('status.loading')
            : toolchainReady
              ? t('status.ready')
              : t('status.missing')}
        </span>

        <select
          className={styles.select}
          aria-label={t('toolbar.compiler')}
          value={state.overrides.compiler}
          onChange={e => setOverrides({ compiler: e.target.value as LatexCompiler })}
        >
          {COMPILERS.map(c => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>

        <button
          type="button"
          className={styles.button}
          disabled={!state.activeFile || !state.dirty || isSaving}
          onClick={() => { void saveFile() }}
        >
          {isSaving ? t('toolbar.saving') : t('toolbar.save')}
        </button>

        <button
          type="button"
          className={`${styles.button} ${styles.primaryButton}`}
          disabled={isCompiling || !toolchainReady}
          onClick={() => { void compile() }}
        >
          {isCompiling ? t('toolbar.compiling') : t('toolbar.compile')}
        </button>

        <button
          type="button"
          className={styles.button}
          disabled={!canViewPdf}
          onClick={() => { void viewPdf() }}
        >
          {t('toolbar.viewPdf')}
        </button>

        <button
          type="button"
          className={styles.button}
          disabled={isCleaning}
          onClick={() => { void clean() }}
        >
          {t('toolbar.clean')}
        </button>

        <span className={styles.spacer} />

        <button
          type="button"
          className={styles.button}
          onClick={() => setShowPaths(prev => !prev)}
        >
          {t('toolbar.paths')}
        </button>
      </div>

      {showPaths && (
        <div className={styles.pathsPanel}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('paths.texBinDir')}</span>
            <input
              className={styles.input}
              value={state.overrides.texBinDir}
              placeholder={detectedBin || t('paths.texBinDirPlaceholder')}
              onChange={e => setOverrides({ texBinDir: e.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('paths.projectDir')}</span>
            <input
              className={styles.input}
              value={state.overrides.projectDir}
              placeholder={state.status?.workspaceDir || t('paths.projectDirPlaceholder')}
              onChange={e => setOverrides({ projectDir: e.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('paths.mainFile')}</span>
            <input
              className={styles.input}
              value={state.overrides.mainFile}
              placeholder={state.status?.resolvedMainFile || t('paths.mainFilePlaceholder')}
              onChange={e => setOverrides({ mainFile: e.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('paths.outputDir')}</span>
            <input
              className={styles.input}
              value={state.overrides.outputDir}
              placeholder={t('paths.outputDirPlaceholder')}
              onChange={e => setOverrides({ outputDir: e.target.value })}
            />
          </label>
          <div className={styles.checkboxRow}>
            <label>
              <input
                type="checkbox"
                checked={state.overrides.runBibtex}
                onChange={e => setOverrides({ runBibtex: e.target.checked })}
              />{' '}
              {t('paths.runBibtex')}
            </label>
            <button
              type="button"
              className={styles.button}
              disabled={isLoading}
              onClick={() => { void refresh(true) }}
            >
              {t('paths.apply')}
            </button>
          </div>
        </div>
      )}

      {state.error && <div className={styles.errorBanner}>{state.error}</div>}

      <div className={styles.fileBar}>
        <span>{t('editor.fileLabel')}</span>
        <select
          className={`${styles.select} ${styles.fileSelect}`}
          value={state.activeFile ?? ''}
          onChange={e => { if (e.target.value) void openFile(e.target.value) }}
          disabled={state.files.length === 0}
        >
          {state.files.length === 0 && <option value="">{t('editor.noFiles')}</option>}
          {state.files.map(file => (
            <option key={file.path} value={file.path}>
              {file.path}{file.isMainCandidate ? ' ★' : ''}
            </option>
          ))}
        </select>
        {state.dirty && <span className={styles.dirtyDot}>{t('editor.unsaved')}</span>}
        <button
          type="button"
          className={styles.button}
          disabled={isLoading}
          onClick={() => { void refresh(true) }}
        >
          {t('toolbar.refresh')}
        </button>
      </div>

      <div className={styles.editorArea}>
        {state.activeFile ? (
          <>
            <div ref={gutterRef} className={styles.gutter} aria-hidden="true">
              {lineNumbers.map(n => <div key={n}>{n}</div>)}
            </div>
            <textarea
              ref={textareaRef}
              className={styles.textarea}
              spellCheck={false}
              value={state.content}
              placeholder={t('editor.placeholder')}
              onChange={e => setContent(e.target.value)}
              onScroll={handleScroll}
              onKeyDown={handleKeyDown}
            />
          </>
        ) : (
          <div className={styles.emptyEditor}>{t('editor.noFiles')}</div>
        )}
      </div>

      {state.embeddedPdfUrl && (
        <div className={styles.pdfDrawer}>
          <div className={styles.outputHeader}>
            <strong>{t('preview.title')}</strong>
            {state.embeddedPdfPath && <span>{state.embeddedPdfPath}</span>}
            <span className={styles.spacer} />
            <button type="button" className={styles.button} onClick={closeEmbeddedPdf}>
              {t('preview.close')}
            </button>
          </div>
          <iframe className={styles.pdfFrame} src={state.embeddedPdfUrl} title={t('preview.title')} />
        </div>
      )}

      <div className={styles.outputPanel}>
        <div className={styles.outputHeader}>
          <button
            type="button"
            className={`${styles.tabBtn} ${outputTab === 'diagnostics' ? styles.tabBtnActive : ''}`}
            onClick={() => setOutputTab('diagnostics')}
          >
            {t('output.diagnostics')}
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${outputTab === 'log' ? styles.tabBtnActive : ''}`}
            onClick={() => setOutputTab('log')}
          >
            {t('output.rawLog')}
          </button>
          <span className={styles.spacer} />
          {state.lastCompile && (
            <span>
              {state.lastCompile.ok ? t('output.compileOk') : t('output.compileFailed')}
              {' · '}
              {t('output.errors')}: {state.lastCompile.errorCount}
              {' · '}
              {t('output.warnings')}: {state.lastCompile.warningCount}
              {' · '}
              {state.lastCompile.durationMs}ms
            </span>
          )}
          {state.notice && <span>{t('output.cleaned')}: {state.notice}</span>}
        </div>
        <div className={styles.outputBody}>
          {outputTab === 'diagnostics' ? (
            state.lastCompile && state.lastCompile.diagnostics.length > 0 ? (
              state.lastCompile.diagnostics.map((d, idx) => (
                <button
                  key={`${d.file ?? ''}:${d.line ?? ''}:${idx}`}
                  type="button"
                  className={styles.diagRow}
                  onClick={() => { void jumpToDiagnostic(d.file, d.line) }}
                >
                  <span className={d.severity === 'error' ? styles.diagError : d.severity === 'warning' ? styles.diagWarning : styles.diagInfo}>
                    [{d.severity.toUpperCase()}]
                  </span>
                  {(d.file || d.line !== null) && (
                    <span>{d.file ?? ''}{d.line !== null ? `:${d.line}` : ''}</span>
                  )}
                  <span>{d.message}</span>
                </button>
              ))
            ) : (
              <div>{t('output.noDiagnostics')}</div>
            )
          ) : (
            <pre className={styles.rawLog}>{state.lastCompile?.rawLog || state.lastCompile?.logTail || ''}</pre>
          )}
        </div>
      </div>
    </div>
  )
}
