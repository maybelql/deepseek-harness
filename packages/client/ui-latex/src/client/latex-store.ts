/**
 * LaTeX workspace store and controller over the `latex` Remote namespace.
 *
 * Manages per-session path overrides, file listing/reading/writing, LaTeX
 * compilation with structured diagnostics, auxiliary artifact cleanup, and
 * PDF preview routing (native document preview tab when inside session
 * workspace, embedded blob preview when outside).
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  LatexCompileResponse,
  LatexCompiler,
  LatexFileEntry,
  LatexStatusResponse,
} from '@deepseek-ai/dsh-latex-kit/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

/** Single-flight busy action tags. */
export type LatexAction = 'load' | 'read' | 'save' | 'compile' | 'clean' | 'preview'

/** Per-session path & compiler overrides editable directly in the LaTeX tab. */
export interface LatexPathOverrides {
  readonly texBinDir: string
  readonly projectDir: string
  readonly mainFile: string
  readonly outputDir: string
  readonly compiler: LatexCompiler
  readonly runBibtex: boolean
}

/** Snapshot rendered by `LatexView`. */
export interface LatexWorkspaceState {
  readonly initialized: boolean
  readonly busy: readonly LatexAction[]
  readonly error: string | null
  readonly notice: string | null
  readonly status: LatexStatusResponse | null
  readonly overrides: LatexPathOverrides
  readonly files: readonly LatexFileEntry[]
  readonly activeFile: string | null
  readonly content: string
  readonly savedContent: string
  readonly dirty: boolean
  readonly lastCompile: LatexCompileResponse | null
  readonly jumpTarget: { readonly line: number; readonly token: number } | null
  readonly embeddedPdfUrl: string | null
  readonly embeddedPdfPath: string | null
}

const DEFAULT_OVERRIDES: LatexPathOverrides = {
  texBinDir: '',
  projectDir: '',
  mainFile: '',
  outputDir: 'build',
  compiler: 'xelatex',
  runBibtex: false,
}

const INITIAL_STATE: LatexWorkspaceState = {
  initialized: false,
  busy: [],
  error: null,
  notice: null,
  status: null,
  overrides: DEFAULT_OVERRIDES,
  files: [],
  activeFile: null,
  content: '',
  savedContent: '',
  dirty: false,
  lastCompile: null,
  jumpTarget: null,
  embeddedPdfUrl: null,
  embeddedPdfPath: null,
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Decode base64 bytes into a Blob URL for embedded PDF preview. */
function base64ToPdfBlobUrl(base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
}

/** Per-session LaTeX workspace controller. */
export class LatexWorkspaceController {
  readonly store: SnapshotStore<LatexWorkspaceState>
  private readonly ctx: ClientContext
  private readonly sessionId: SessionId
  private jumpCounter = 0

  constructor(ctx: ClientContext, sessionId: SessionId) {
    this.ctx = ctx
    this.sessionId = sessionId
    this.store = createSnapshotStore<LatexWorkspaceState>(INITIAL_STATE)
  }

  private set(patch: Partial<LatexWorkspaceState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  private startAction(action: LatexAction): boolean {
    const snap = this.store.getSnapshot()
    if (snap.busy.includes(action)) return false
    this.set({ busy: [...snap.busy, action], error: null })
    return true
  }

  private endAction(action: LatexAction, patch: Partial<LatexWorkspaceState> = {}): void {
    const snap = this.store.getSnapshot()
    this.set({ ...patch, busy: snap.busy.filter(a => a !== action) })
  }

  /** Update local override fields without immediately hitting the Host. */
  setOverrides(patch: Partial<LatexPathOverrides>): void {
    const snap = this.store.getSnapshot()
    this.set({ overrides: { ...snap.overrides, ...patch } })
  }

  /** Update editor buffer text and track dirty state. */
  setContent(content: string): void {
    const snap = this.store.getSnapshot()
    this.set({ content, dirty: content !== snap.savedContent })
  }

  /** Load status and project file list; auto-selects main .tex on first load. */
  async refresh(useOverrides = false): Promise<void> {
    if (!this.startAction('load')) return
    const snap = this.store.getSnapshot()
    const ov = snap.overrides
    try {
      const statusRes = await this.ctx.remote.latex.status({
        sessionId: String(this.sessionId),
        ...(useOverrides && ov.texBinDir.trim() !== '' ? { texBinDir: ov.texBinDir.trim() } : {}),
        ...(useOverrides && ov.projectDir.trim() !== '' ? { projectDir: ov.projectDir.trim() } : {}),
        ...(useOverrides && ov.mainFile.trim() !== '' ? { mainFile: ov.mainFile.trim() } : {}),
        ...(useOverrides && ov.outputDir.trim() !== '' ? { outputDir: ov.outputDir.trim() } : {}),
        ...(useOverrides ? { compiler: ov.compiler } : {}),
      })
      if (!statusRes.ok) throw new Error(statusRes.error.message)
      const status = statusRes.value

      const nextOverrides: LatexPathOverrides = useOverrides
        ? ov
        : {
            texBinDir: status.config.texBinDir,
            projectDir: status.config.projectDir,
            mainFile: status.config.mainFile,
            outputDir: status.config.outputDir,
            compiler: status.config.compiler,
            runBibtex: status.config.runBibtex,
          }

      let files: LatexFileEntry[] = []
      let detectedMain: string | null = status.resolvedMainFile
      if (status.resolvedProjectDir) {
        const listRes = await this.ctx.remote.latex.listFiles({
          sessionId: String(this.sessionId),
          projectDir: status.resolvedProjectDir,
        })
        if (listRes.ok) {
          files = listRes.value.files
          detectedMain = detectedMain ?? listRes.value.detectedMainFile
        }
      }

      const currentActive = this.store.getSnapshot().activeFile
      const activeExists = currentActive !== null && files.some(f => f.path === currentActive)
      const nextActive = activeExists ? currentActive : (detectedMain ?? files[0]?.path ?? null)

      this.endAction('load', {
        initialized: true,
        status,
        overrides: nextOverrides,
        files,
        notice: null,
      })

      if (nextActive !== null && (!activeExists || !snap.initialized)) {
        await this.openFile(nextActive)
      }
    } catch (error) {
      this.endAction('load', { initialized: true, error: errorMessage(error) })
    }
  }

  /** Read a project file into the editor. */
  async openFile(path: string, line?: number): Promise<void> {
    if (!this.startAction('read')) return
    const snap = this.store.getSnapshot()
    const projectDir = snap.overrides.projectDir.trim() || snap.status?.resolvedProjectDir || undefined
    try {
      const res = await this.ctx.remote.latex.readFile({
        sessionId: String(this.sessionId),
        ...(projectDir ? { projectDir } : {}),
        path,
      })
      if (!res.ok) throw new Error(res.error.message)
      this.endAction('read', {
        activeFile: res.value.path,
        content: res.value.content,
        savedContent: res.value.content,
        dirty: false,
        ...(line !== undefined ? { jumpTarget: { line, token: ++this.jumpCounter } } : {}),
      })
    } catch (error) {
      this.endAction('read', { error: errorMessage(error) })
    }
  }

  /** Jump to a file/line from a diagnostic entry. */
  async jumpToDiagnostic(file: string | null, line: number | null): Promise<void> {
    const snap = this.store.getSnapshot()
    const normalized = file?.replace(/\\/g, '/').replace(/^\.\//, '') ?? null
    if (normalized !== null && normalized !== snap.activeFile) {
      const matched = snap.files.find(f => f.path === normalized || f.path.endsWith(`/${normalized}`) || f.name === normalized)
      if (matched) {
        await this.openFile(matched.path, line ?? undefined)
        return
      }
    }
    if (line !== null) {
      this.set({ jumpTarget: { line, token: ++this.jumpCounter } })
    }
  }

  /** Save the active editor file to disk. */
  async saveFile(): Promise<boolean> {
    const snap = this.store.getSnapshot()
    if (!snap.activeFile) return false
    if (!this.startAction('save')) return false
    const projectDir = snap.overrides.projectDir.trim() || snap.status?.resolvedProjectDir || undefined
    try {
      const res = await this.ctx.remote.latex.writeFile({
        sessionId: String(this.sessionId),
        ...(projectDir ? { projectDir } : {}),
        path: snap.activeFile,
        content: snap.content,
      })
      if (!res.ok) throw new Error(res.error.message)
      this.endAction('save', { savedContent: snap.content, dirty: false, notice: null })
      return true
    } catch (error) {
      this.endAction('save', { error: errorMessage(error) })
      return false
    }
  }

  /** Save dirty changes if needed, then compile the LaTeX project. */
  async compile(): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.dirty && before.activeFile) {
      const saved = await this.saveFile()
      if (!saved) return
    }
    if (!this.startAction('compile')) return
    const snap = this.store.getSnapshot()
    const ov = snap.overrides
    try {
      const res = await this.ctx.remote.latex.compile({
        sessionId: String(this.sessionId),
        ...(ov.texBinDir.trim() !== '' ? { texBinDir: ov.texBinDir.trim() } : {}),
        ...(ov.projectDir.trim() !== '' ? { projectDir: ov.projectDir.trim() } : {}),
        ...(ov.mainFile.trim() !== '' ? { mainFile: ov.mainFile.trim() } : {}),
        ...(ov.outputDir.trim() !== '' ? { outputDir: ov.outputDir.trim() } : {}),
        compiler: ov.compiler,
        runBibtex: ov.runBibtex,
      })
      if (!res.ok) throw new Error(res.error.message)
      const compileResult = res.value
      const nextStatus = snap.status
        ? {
            ...snap.status,
            pdfPath: compileResult.pdfPath,
            pdfExists: compileResult.pdfExists,
            pdfRelativeToWorkspace: compileResult.pdfRelativeToWorkspace,
          }
        : null
      this.endAction('compile', {
        lastCompile: compileResult,
        status: nextStatus,
        notice: null,
      })
      if (compileResult.ok && snap.embeddedPdfUrl !== null && compileResult.pdfPath) {
        await this.openEmbeddedPdf(compileResult.pdfPath)
      }
    } catch (error) {
      this.endAction('compile', { error: errorMessage(error) })
    }
  }

  /** Open the compiled PDF in DSH's native document preview tab (if inside workspace) or embedded viewer. */
  async viewPdf(): Promise<void> {
    const snap = this.store.getSnapshot()
    const rel = snap.lastCompile?.pdfRelativeToWorkspace ?? snap.status?.pdfRelativeToWorkspace ?? null
    const pdfPath = snap.lastCompile?.pdfPath ?? snap.status?.pdfPath ?? null

    if (rel !== null) {
      const address = sessionFileAddress(this.sessionId, rel)
      const sidebarRight = this.ctx.get('sidebarRight')
      if (sidebarRight) {
        sidebarRight.openResource(address)
        return
      }
    }

    if (pdfPath) {
      await this.openEmbeddedPdf(pdfPath)
    }
  }

  private async openEmbeddedPdf(pdfPath: string): Promise<void> {
    if (!this.startAction('preview')) return
    try {
      const res = await this.ctx.remote.latex.readPdf({
        sessionId: String(this.sessionId),
        pdfPath,
      })
      if (!res.ok) throw new Error(res.error.message)
      const prevUrl = this.store.getSnapshot().embeddedPdfUrl
      if (prevUrl) URL.revokeObjectURL(prevUrl)
      const nextUrl = base64ToPdfBlobUrl(res.value.base64)
      this.endAction('preview', {
        embeddedPdfUrl: nextUrl,
        embeddedPdfPath: res.value.pdfPath,
      })
    } catch (error) {
      this.endAction('preview', { error: errorMessage(error) })
    }
  }

  /** Close the embedded PDF drawer and release its Blob URL. */
  closeEmbeddedPdf(): void {
    const prevUrl = this.store.getSnapshot().embeddedPdfUrl
    if (prevUrl) URL.revokeObjectURL(prevUrl)
    this.set({ embeddedPdfUrl: null, embeddedPdfPath: null })
  }

  /** Clean auxiliary TeX build artifacts. */
  async clean(): Promise<void> {
    if (!this.startAction('clean')) return
    const snap = this.store.getSnapshot()
    const ov = snap.overrides
    try {
      const res = await this.ctx.remote.latex.clean({
        sessionId: String(this.sessionId),
        ...(ov.projectDir.trim() !== '' ? { projectDir: ov.projectDir.trim() } : {}),
        ...(ov.outputDir.trim() !== '' ? { outputDir: ov.outputDir.trim() } : {}),
        ...(ov.mainFile.trim() !== '' ? { mainFile: ov.mainFile.trim() } : {}),
      })
      if (!res.ok) throw new Error(res.error.message)
      this.endAction('clean', {
        notice: `${res.value.removedFiles.length}`,
      })
    } catch (error) {
      this.endAction('clean', { error: errorMessage(error) })
    }
  }

  /** Release any allocated Blob URLs on teardown. */
  dispose(): void {
    const prevUrl = this.store.getSnapshot().embeddedPdfUrl
    if (prevUrl) URL.revokeObjectURL(prevUrl)
  }
}
