/** Main Office document editor body mounted in the sidebar document slot. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, IconListPenOutlineRegular, IconRefreshOutlineRegular, IconSaveOutlineRegular,
  IconSparkleRegular, IconTrashOutlineRegular, IconWarningTriangleOutlineRegular, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type { Sheet } from '@fortune-sheet/core'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { CommentsSidebar } from './CommentsSidebar.tsx'
import { ExcelEditorView } from './ExcelEditorView.tsx'
import { PptEditorView } from './PptEditorView.tsx'
import { WordEditorView } from './WordEditorView.tsx'
import { buildAgentPrompt } from './agent-prompt.ts'
import { parseXlsx, saveXlsx, type ExcelWorkbookModel } from './excel-engine.ts'
import {
  parseDocx, parsePptx, saveDocx, savePptx,
  type DocxDocumentModel, type OfficeComment, type PptxPresentationModel,
} from './ooxml/index.ts'
import { base64ToBytes, bytesToBase64, formatOfPath, hostFileOf } from './rpc.ts'
import {
  anchorOfComment, type CommentAnchor, type FocusCommentRequest, type OfficeEditorInjected, type OfficeFormat,
  type WriteOfficeDocumentRequest,
} from './types.ts'
import css from './OfficeEditorBody.module.css'

type LoadedDocument =
  | { readonly format: 'docx'; readonly model: DocxDocumentModel }
  | { readonly format: 'pptx'; readonly model: PptxPresentationModel }
  | { readonly format: 'xlsx'; readonly model: ExcelWorkbookModel }

type Snapshot =
  | { readonly format: 'docx'; readonly model: DocxDocumentModel; readonly comments: readonly OfficeComment[]; readonly originalBytes: Uint8Array }
  | { readonly format: 'pptx'; readonly model: PptxPresentationModel; readonly comments: readonly OfficeComment[]; readonly originalBytes: Uint8Array }
  | { readonly format: 'xlsx'; readonly comments: readonly OfficeComment[]; readonly originalBytes: Uint8Array }

interface ToastState {
  readonly kind: 'success' | 'error' | 'info'
  readonly message: string
}

interface ConflictState {
  readonly diskVersion: string
}

const FORMAT_TITLE: Record<OfficeFormat, 'format.docx' | 'format.pptx' | 'format.xlsx'> = {
  docx: 'format.docx',
  pptx: 'format.pptx',
  xlsx: 'format.xlsx',
}

function normalizeComments(
  format: OfficeFormat, comments: readonly OfficeComment[], t: OfficeEditorBodyProps['t'],
): readonly OfficeComment[] {
  return comments.map((comment) => {
    let anchorLabel = comment.anchorLabel
    if (format === 'docx') {
      const match = /^\?\s*(\d+)\s*\?$/u.exec(anchorLabel)
      if (match !== null) anchorLabel = t('word.anchor.paragraph', { index: Number(match[1]) })
    } else if (format === 'pptx') {
      const match = /^\?+\s*(\d+)$/u.exec(anchorLabel)
      if (match !== null) anchorLabel = t('ppt.slideAnchor', { number: Number(match[1]) })
    }
    return anchorLabel === comment.anchorLabel ? comment : { ...comment, anchorLabel }
  })
}

/** Composed props of the Office editor body. */
export type OfficeEditorBodyProps = DocumentPreviewProps & PropsLocale<'officeEditor'> & OfficeEditorInjected

/**
 * Load, edit, comment on, and save one Office document through `remote.officeEditor`.
 * @param props - document renderer owner inputs, locale, and injected Remote operations.
 * @returns the Office editor sidebar body.
 */
export function OfficeEditorBody(props: OfficeEditorBodyProps): ReactNode {
  const { content, resourceAddress, sessionId, t, sendToAgent, statDocument, writeDocument } = props
  const { tab } = props.useTabInfo()
  const tabSignal = tab.signal
  const file = useMemo(() => {
    try {
      return hostFileOf(resourceAddress)
    } catch (error) {
      // Non-session resource addresses are rejected by the renderer registration before mounting.
      void error
      return null
    }
  }, [resourceAddress])

  const [doc, setDoc] = useState<LoadedDocument | null>(null)
  const [comments, setComments] = useState<readonly OfficeComment[]>([])
  const [version, setVersion] = useState('')
  const [absolutePath, setAbsolutePath] = useState('')
  const [dirty, setDirty] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [toast, setToast] = useState<ToastState | null>(null)
  const [loadNonce, setLoadNonce] = useState(0)
  const [resetNonce, setResetNonce] = useState(0)
  const [commentsOpen, setCommentsOpen] = useState(true)
  const [author, setAuthor] = useState(() => t('comments.defaultAuthor'))
  const [selectedAnchor, setSelectedAnchor] = useState<CommentAnchor | null>(null)
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
  const [focusComment, setFocusComment] = useState<FocusCommentRequest | null>(null)
  const [sendingKey, setSendingKey] = useState<string | null>(null)

  const snapshotRef = useRef<Snapshot | null>(null)
  const savingRef = useRef(false)
  const sendingRef = useRef(false)
  const focusNonceRef = useRef(0)
  const commentCounterRef = useRef(0)
  const reloadRequestedRef = useRef(false)
  const loadedAddressRef = useRef('')
  const tRef = useRef(t)
  tRef.current = t
  const readDocumentRef = useRef(props.readDocument)
  readDocumentRef.current = props.readDocument
  const contentRef = useRef(content)
  contentRef.current = content
  const stateRef = useRef({ doc, comments, version, absolutePath, dirty, saving })
  stateRef.current = { doc, comments, version, absolutePath, dirty, saving }
  const contentRevision = content.kind === 'renderer' ? content.revision : -1

  useEffect(() => {
    if (file === null) {
      setLoading(false)
      setLoadError(tRef.current('error.unsupported'))
      return
    }
    if (loadedAddressRef.current !== resourceAddress) {
      loadedAddressRef.current = resourceAddress
      setDoc(null)
      setComments([])
      setSelectedAnchor(null)
      setActiveCommentId(null)
      setFocusComment(null)
      snapshotRef.current = null
    }
    const controller = new AbortController()
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, tabSignal])
      : controller.signal
    let active = true
    setLoading(true)
    setLoadError(null)
    void (async () => {
      try {
        const result = await readDocumentRef.current(file, signal)
        if (!active) return
        if (!result.ok) throw new Error(tRef.current('error.load', { message: result.error.message }))
        const value = result.value
        if (!value.ok) {
          throw new Error(value.error !== undefined && value.error !== ''
            ? tRef.current('error.load', { message: value.error })
            : tRef.current('error.invalid'))
        }
        const bytes = base64ToBytes(value.base64)
        const format = formatOfPath(value.absolutePath !== '' ? value.absolutePath : file.path)
        let loaded: LoadedDocument
        try {
          if (format === 'docx') {
            loaded = { format: 'docx', model: parseDocx(bytes) }
          } else if (format === 'pptx') {
            loaded = { format: 'pptx', model: parsePptx(bytes) }
          } else {
            loaded = { format: 'xlsx', model: await parseXlsx(bytes) }
          }
        } catch (error) {
          void error
          throw new Error(tRef.current('error.invalid'))
        }
        if (!active) return
        const loadedComments = normalizeComments(loaded.format, loaded.model.comments, tRef.current)
        setDoc(loaded)
        setComments(loadedComments)
        setVersion(value.version)
        setAbsolutePath(value.absolutePath !== '' ? value.absolutePath : file.path)
        if (loaded.format === 'xlsx') {
          snapshotRef.current = { format: 'xlsx', comments: loadedComments, originalBytes: bytes }
        } else if (loaded.format === 'docx') {
          snapshotRef.current = { format: 'docx', model: loaded.model, comments: loadedComments, originalBytes: bytes }
        } else {
          snapshotRef.current = { format: 'pptx', model: loaded.model, comments: loadedComments, originalBytes: bytes }
        }
        setDirty(false)
        setConflict(null)
        setSelectedAnchor(null)
        setActiveCommentId(null)
        setFocusComment(null)
        setResetNonce(count => count + 1)
        setLoading(false)
        const currentContent = contentRef.current
        if (currentContent.kind === 'renderer') currentContent.loaded(value.version)
        if (reloadRequestedRef.current) {
          reloadRequestedRef.current = false
          setToast({ kind: 'success', message: tRef.current('toast.reloaded') })
        }
      } catch (error) {
        if (!active || signal.aborted) return
        reloadRequestedRef.current = false
        const message = error instanceof Error ? error.message : String(error)
        setLoading(false)
        setLoadError(message)
        const currentContent = contentRef.current
        if (currentContent.kind === 'renderer') currentContent.failed()
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [file, resourceAddress, contentRevision, loadNonce, tabSignal])

  useEffect(() => {
    if (toast === null) return
    const timer = window.setTimeout(() => { setToast(null) }, 4000)
    return () => { window.clearTimeout(timer) }
  }, [toast])

  const reloadFromDisk = useCallback((): void => {
    reloadRequestedRef.current = true
    setConflict(null)
    setLoadNonce(count => count + 1)
  }, [])

  const discardChanges = useCallback((): void => {
    const snapshot = snapshotRef.current
    if (snapshot === null) return
    const finish = (): void => {
      setComments(snapshot.comments)
      setDirty(false)
      setConflict(null)
      setResetNonce(count => count + 1)
      setToast({ kind: 'info', message: tRef.current('toast.discarded') })
    }
    if (snapshot.format === 'xlsx') {
      void parseXlsx(snapshot.originalBytes).then((parsed) => {
        setDoc({ format: 'xlsx', model: parsed })
        finish()
      }, (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        setToast({ kind: 'error', message: tRef.current('toast.loadFailed', { message }) })
      })
      return
    }
    if (snapshot.format === 'docx') {
      setDoc({ format: 'docx', model: snapshot.model })
    } else {
      setDoc({ format: 'pptx', model: snapshot.model })
    }
    finish()
  }, [])

  const saveDocument = useCallback(async (force: boolean): Promise<void> => {
    if (savingRef.current) return
    const current = stateRef.current
    if (current.doc === null || file === null) return
    if (!force && !current.dirty) return
    savingRef.current = true
    setSaving(true)
    try {
      if (!force) {
        const stat = await statDocument(file, new AbortController().signal)
        if (stat.ok && stat.value.ok && current.version !== '' && stat.value.version !== current.version) {
          setConflict({ diskVersion: stat.value.version })
          setToast({ kind: 'info', message: tRef.current('toast.conflict') })
          return
        }
      }
      const activeDoc = current.doc
      let bytes: Uint8Array
      if (activeDoc.format === 'docx') {
        bytes = saveDocx({ ...activeDoc.model, comments: current.comments })
      } else if (activeDoc.format === 'pptx') {
        bytes = savePptx({ ...activeDoc.model, comments: current.comments })
      } else {
        const snapshot = snapshotRef.current
        if (snapshot === null) throw new Error(tRef.current('error.save'))
        bytes = await saveXlsx(snapshot.originalBytes, activeDoc.model.sheets, current.comments)
      }
      const request: WriteOfficeDocumentRequest = {
        sessionId: file.sessionId,
        path: file.path,
        base64: bytesToBase64(bytes),
        ...(current.version === '' ? {} : { expectedVersion: current.version }),
        ...(force ? { force: true } : {}),
      }
      const result = await writeDocument(request, new AbortController().signal)
      if (!result.ok) throw new Error(result.error.message)
      const value = result.value
      if (!value.ok) {
        if (value.conflict === true) {
          setConflict({ diskVersion: value.currentVersion ?? '' })
          setToast({ kind: 'info', message: tRef.current('toast.conflict') })
          return
        }
        throw new Error(value.error !== undefined && value.error !== '' ? value.error : tRef.current('error.save'))
      }
      const savedComments = current.comments
      if (activeDoc.format === 'docx') {
        const model = { ...activeDoc.model, comments: savedComments }
        setDoc({ format: 'docx', model })
        snapshotRef.current = { format: 'docx', model, comments: savedComments, originalBytes: bytes }
      } else if (activeDoc.format === 'pptx') {
        const model = { ...activeDoc.model, comments: savedComments }
        setDoc({ format: 'pptx', model })
        snapshotRef.current = { format: 'pptx', model, comments: savedComments, originalBytes: bytes }
      } else {
        snapshotRef.current = { format: 'xlsx', comments: savedComments, originalBytes: bytes }
      }
      if (value.version !== undefined && value.version !== '') setVersion(value.version)
      if (value.absolutePath !== undefined && value.absolutePath !== '') setAbsolutePath(value.absolutePath)
      setDirty(false)
      setConflict(null)
      setToast({ kind: 'success', message: tRef.current('toast.saved') })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ kind: 'error', message: tRef.current('toast.saveFailed', { message }) })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [file, statDocument, writeDocument])

  const saveRef = useRef(saveDocument)
  saveRef.current = saveDocument
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveRef.current(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [])

  const handleDocxChange = useCallback((model: DocxDocumentModel): void => {
    setDoc(previous => previous?.format === 'docx' ? { format: 'docx', model } : previous)
    setDirty(true)
  }, [])

  const handlePptxChange = useCallback((model: PptxPresentationModel): void => {
    setDoc(previous => previous?.format === 'pptx' ? { format: 'pptx', model } : previous)
    setDirty(true)
  }, [])

  const handleSheetsChange = useCallback((sheets: Sheet[], changed: boolean): void => {
    setDoc(previous => previous?.format === 'xlsx'
      ? { format: 'xlsx', model: { ...previous.model, sheets } }
      : previous)
    if (changed) setDirty(true)
  }, [])

  const handleSelectAnchor = useCallback((anchor: CommentAnchor): void => {
    setSelectedAnchor(anchor)
  }, [])

  const handleAddComment = useCallback((input: {
    readonly text: string; readonly author: string; readonly anchor: CommentAnchor
  }): void => {
    commentCounterRef.current += 1
    const id = `comment-${Date.now().toString(36)}-${commentCounterRef.current.toString(36)}`
    const comment: OfficeComment = {
      id,
      author: input.author,
      date: new Date().toISOString(),
      text: input.text,
      anchorLabel: input.anchor.anchorLabel,
      anchorRef: input.anchor.anchorRef,
      resolved: false,
      ...(input.anchor.quote === undefined ? {} : { quote: input.anchor.quote }),
      ...(input.anchor.x === undefined ? {} : { x: input.anchor.x }),
      ...(input.anchor.y === undefined ? {} : { y: input.anchor.y }),
    }
    setComments(previous => [...previous, comment])
    setDoc((previous) => {
      if (previous === null || previous.format !== 'docx') return previous
      return {
        format: 'docx',
        model: {
          ...previous.model,
          blocks: previous.model.blocks.map(block =>
            block.kind === 'paragraph'
            && (block.id === input.anchor.anchorRef || `p:${block.id}` === input.anchor.anchorRef)
            && !block.commentIds.includes(id)
              ? { ...block, commentIds: [...block.commentIds, id] }
              : block),
        },
      }
    })
    setActiveCommentId(id)
    setDirty(true)
  }, [])

  const handleResolveComment = useCallback((id: string, resolved: boolean): void => {
    setComments(previous => previous.map(comment => comment.id === id ? { ...comment, resolved } : comment))
    setDirty(true)
  }, [])

  const handleDeleteComment = useCallback((id: string): void => {
    setComments(previous => previous.filter(comment => comment.id !== id))
    setDoc((previous) => {
      if (previous === null || previous.format !== 'docx') return previous
      return {
        format: 'docx',
        model: {
          ...previous.model,
          blocks: previous.model.blocks.map(block =>
            block.kind === 'paragraph' && block.commentIds.includes(id)
              ? { ...block, commentIds: block.commentIds.filter(commentId => commentId !== id) }
              : block),
        },
      }
    })
    setActiveCommentId(previous => previous === id ? null : previous)
    setFocusComment(previous => previous?.commentId === id ? null : previous)
    setDirty(true)
  }, [])

  const handleLocateComment = useCallback((comment: OfficeComment): void => {
    setActiveCommentId(comment.id)
    focusNonceRef.current += 1
    setFocusComment({ commentId: comment.id, nonce: focusNonceRef.current })
    setSelectedAnchor(anchorOfComment(comment))
  }, [])

  const handleOpenComment = useCallback((commentId: string): void => {
    setCommentsOpen(true)
    setActiveCommentId(commentId)
  }, [])

  const sendComments = useCallback(async (targets: readonly OfficeComment[], key: string): Promise<void> => {
    if (sendingRef.current || file === null) return
    const current = stateRef.current
    if (current.doc === null) return
    sendingRef.current = true
    setSendingKey(key)
    try {
      const path = current.absolutePath !== '' ? current.absolutePath : file.path
      const prompt = buildAgentPrompt({ filePath: path, format: current.doc.format, comments: targets })
      const result = await sendToAgent(sessionId, prompt)
      if (!result.ok) {
        setToast({ kind: 'error', message: tRef.current('toast.sendFailed', { message: result.error.message }) })
        return
      }
      const message = targets.length === 0
        ? tRef.current('toast.sentDocument')
        : targets.length === 1
          ? tRef.current('toast.sentSingle')
          : tRef.current('toast.sentToAgent', { count: targets.length })
      setToast({ kind: 'success', message })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ kind: 'error', message: tRef.current('toast.sendFailed', { message }) })
    } finally {
      sendingRef.current = false
      setSendingKey(null)
    }
  }, [file, sendToAgent, sessionId])

  const handleSendComment = useCallback((comment: OfficeComment): void => {
    void sendComments([comment], comment.id)
  }, [sendComments])

  const handleSendAll = useCallback((): void => {
    void sendComments(stateRef.current.comments, 'all')
  }, [sendComments])

  const handleSendDocument = useCallback((): void => {
    void sendComments(stateRef.current.comments, 'all')
  }, [sendComments])

  if (loadError !== null) {
    return (
      <div className={css.root} data-office-editor>
        <div className={css.status} role="alert">
          <p className={css.statusText}>{loadError}</p>
          <Button size="sm" onClick={reloadFromDisk}>{t('retry')}</Button>
        </div>
      </div>
    )
  }

  if (doc === null) {
    return (
      <div className={css.root} data-office-editor>
        <div className={css.status} role="status" aria-label={t('loading')}>
          <StateDot state="ongoing" size={28} />
          <span>{t('loading')}</span>
        </div>
      </div>
    )
  }

  const format = doc.format
  const displayPath = absolutePath !== '' ? absolutePath : file?.path ?? ''
  const displayName = pathPartsOf(displayPath).name
  const formatClass = format === 'docx' ? css.formatDocx : format === 'pptx' ? css.formatPptx : css.formatXlsx
  const toolbarDisabled = loading || saving || sendingKey !== null

  return (
    <div className={css.root} data-office-editor data-office-format={format}>
      <header className={css.toolbar} aria-label={t(FORMAT_TITLE[format])}>
        <span className={`${css.formatBadge} ${formatClass}`}>{format.toUpperCase()}</span>
        <span className={css.fileName} title={displayPath}>{displayName !== '' ? displayName : t(FORMAT_TITLE[format])}</span>
        <span className={dirty ? `${css.dirtyDot} ${css.dirtyDotActive}` : css.dirtyDot}
          role="status" aria-label={dirty ? t('toolbar.unsaved') : t('toolbar.clean')}
          title={dirty ? t('toolbar.unsaved') : t('toolbar.clean')} />
        <span className={css.spacer} />
        <button type="button" className={`${css.toolButton} ${css.toolButtonPrimary}`}
          disabled={!dirty || toolbarDisabled} onClick={() => { void saveDocument(false) }}>
          <IconSaveOutlineRegular size={15} />
          <span>{saving ? t('toolbar.saving') : t('toolbar.save')}</span>
          <kbd className={css.shortcut}>{t('toolbar.saveShortcut')}</kbd>
        </button>
        <button type="button" className={css.toolButton} disabled={toolbarDisabled}
          title={t('toolbar.reload')} onClick={reloadFromDisk}>
          <IconRefreshOutlineRegular size={15} />
          <span>{t('toolbar.reload')}</span>
        </button>
        <button type="button" className={css.toolButton} disabled={!dirty || toolbarDisabled}
          title={t('toolbar.discard')} onClick={discardChanges}>
          <IconTrashOutlineRegular size={15} />
          <span>{t('toolbar.discard')}</span>
        </button>
        <button type="button" className={`${css.toolButton} ${css.toolButtonAgent}`} disabled={toolbarDisabled}
          title={t('toolbar.sendToAgent')} onClick={handleSendDocument}>
          <IconSparkleRegular size={15} />
          <span>{sendingKey === 'all' ? t('comments.sending') : t('toolbar.sendToAgent')}</span>
        </button>
        <button type="button" className={commentsOpen ? `${css.toolButton} ${css.toolButtonActive}` : css.toolButton}
          aria-pressed={commentsOpen} onClick={() => { setCommentsOpen(open => !open) }}>
          <IconListPenOutlineRegular size={15} />
          <span>{t('toolbar.commentsCount', { count: comments.length })}</span>
        </button>
      </header>

      {conflict !== null && (
        <div className={css.conflictBar} role="alert">
          <IconWarningTriangleOutlineRegular size={16} />
          <div className={css.conflictText}>
            <strong>{t('conflict.title')}</strong>
            <span>{t('conflict.description')}</span>
          </div>
          <button type="button" className={css.conflictButton} onClick={reloadFromDisk}>
            {t('conflict.reload')}
          </button>
          <button type="button" className={`${css.conflictButton} ${css.conflictPrimary}`}
            disabled={saving} onClick={() => { void saveDocument(true) }}>
            {saving ? t('toolbar.saving') : t('conflict.overwrite')}
          </button>
        </div>
      )}

      <div className={css.bodyArea}>
        <div className={css.viewArea}>
          {doc.format === 'docx' && (
            <WordEditorView
              key={`docx-${String(resetNonce)}`}
              t={t}
              model={doc.model}
              comments={comments}
              activeCommentId={activeCommentId}
              focusComment={focusComment}
              commentsOpen={commentsOpen}
              onToggleComments={() => { setCommentsOpen(open => !open) }}
              onModelChange={handleDocxChange}
              onSelectAnchor={handleSelectAnchor}
              onOpenComment={handleOpenComment}
            />
          )}
          {doc.format === 'pptx' && (
            <PptEditorView
              key={`pptx-${String(resetNonce)}`}
              t={t}
              model={doc.model}
              comments={comments}
              activeCommentId={activeCommentId}
              focusComment={focusComment}
              onModelChange={handlePptxChange}
              onSelectAnchor={handleSelectAnchor}
              onOpenComment={handleOpenComment}
            />
          )}
          {doc.format === 'xlsx' && (
            <ExcelEditorView
              key={`xlsx-${String(resetNonce)}`}
              t={t}
              sheets={doc.model.sheets}
              comments={comments}
              focusComment={focusComment}
              onSheetsChange={handleSheetsChange}
              onSelectAnchor={handleSelectAnchor}
            />
          )}
        </div>
        {commentsOpen && (
          <CommentsSidebar
            t={t}
            comments={comments}
            activeCommentId={activeCommentId}
            selectedAnchor={selectedAnchor}
            author={author}
            onAuthorChange={setAuthor}
            onAddComment={handleAddComment}
            onResolveComment={handleResolveComment}
            onDeleteComment={handleDeleteComment}
            onLocateComment={handleLocateComment}
            onSendComment={handleSendComment}
            onSendAll={handleSendAll}
            onClose={() => { setCommentsOpen(false) }}
            sendingKey={sendingKey}
          />
        )}
      </div>

      {toast !== null && (
        <div className={`${css.toast} ${toast.kind === 'error' ? css.toastError : toast.kind === 'success' ? css.toastSuccess : css.toastInfo}`}
          role="status" aria-live="polite">
          {toast.message}
        </div>
      )}
    </div>
  )
}
