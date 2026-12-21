/** Application root and document stylesheet ownership. */
import { createElement, useLayoutEffect, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, hydrateRoot, type Root } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import type { UiRendererService } from './index.ts'
import { buildRenderApp } from './app.tsx'
import { createDocumentPortal } from './document-portal.tsx'
import { bindDocumentViewport } from './document-viewport.ts'
import { RootErrorCapture } from './root-errors.ts'
import { DocumentStyles } from './styles/document-styles.ts'

interface BootSnapshot {
  className: string
  html: string
}

/** Hydrate the kernel-owned loading DOM before replacing it with the application. */
function BootHandoff(props: { app: () => ReactNode; boot: BootSnapshot }): ReactNode {
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => { setReady(true) }, [])
  if (ready) return props.app()
  return createElement('div', {
    className: props.boot.className,
    'data-dsh-boot': '',
    dangerouslySetInnerHTML: { __html: props.boot.html },
  })
}

/**
 * Mount React while preserving the framework-free boot DOM through hydration. A
 * fresh root renders synchronously, so an uncaught initial render error fails the mount.
 */
function mountApp(container: HTMLElement, app: () => ReactNode, errors: RootErrorCapture): Root {
  const boot = container.querySelector<HTMLElement>(':scope > [data-dsh-boot]')
  if (boot !== null) {
    return hydrateRoot(container, createElement(BootHandoff, {
      app,
      boot: { className: boot.className, html: boot.innerHTML },
    }), errors.options)
  }
  const root = createRoot(container, errors.options)
  try {
    errors.run(() => { flushSync(() => { root.render(app()) }) })
    return root
  } catch (error) {
    try {
      errors.run(() => { root.unmount() })
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'renderer: render and root cleanup failed', { cause: error })
    }
    throw error
  }
}

/** Resources belonging to one mount, retained so stale cleanup cannot affect a later mount. */
interface RendererMount {
  readonly container: HTMLElement
  readonly styles: DocumentStyles
  readonly errors: RootErrorCapture
  releaseDocumentProps?: () => void
  root?: Root | undefined
  releasing?: boolean
  recoveryTimer?: ReturnType<typeof setTimeout> | undefined
  recoveryAttempts: number
  lastRecoveryAt: number
}

const MAX_AUTO_RECOVERY_ATTEMPTS = 2
const RECOVERY_WINDOW_MS = 30_000
const RECOVERY_DELAY_MS = 180

/** Render a minimal framework-free recovery card so an unrecoverable root crash never leaves a silent white screen. */
function renderRecoveryFallback(container: HTMLElement, error: unknown): void {
  const doc = container.ownerDocument
  const message = error instanceof Error ? error.message : String(error)
  const wrapper = doc.createElement('div')
  wrapper.setAttribute('data-dsh-root-recovery', '')
  wrapper.style.cssText = [
    'display:flex;align-items:center;justify-content:center;height:100vh;width:100vw;padding:24px;box-sizing:border-box;',
    'font-family:system-ui,-apple-system,sans-serif;',
    'background:var(--dsw-alias-bg-base,#f9fafb);color:var(--dsw-alias-label-primary,#111827);',
  ].join('')
  const card = doc.createElement('div')
  card.style.cssText = [
    'max-width:460px;width:100%;padding:24px;border-radius:12px;display:flex;flex-direction:column;gap:12px;',
    'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,0.12));',
    'background:var(--dsw-alias-bg-layer-2,#ffffff);box-shadow:0 8px 24px rgba(0,0,0,0.08);',
  ].join('')
  const title = doc.createElement('h2')
  title.textContent = '界面发生异常 / Interface interrupted'
  title.style.cssText = 'margin:0;font-size:16px;font-weight:600;'
  const detail = doc.createElement('p')
  detail.textContent = message
  detail.style.cssText = 'margin:0;font-size:13px;line-height:1.5;opacity:0.8;word-break:break-word;'
  const reload = doc.createElement('button')
  reload.type = 'button'
  reload.textContent = '重新加载页面 / Reload'
  reload.style.cssText = [
    'align-self:flex-start;padding:8px 16px;border-radius:8px;border:none;cursor:pointer;',
    'font-size:13px;font-weight:500;background:#2563eb;color:#ffffff;',
  ].join('')
  reload.addEventListener('click', () => { doc.defaultView?.location.reload() })
  card.append(title, detail, reload)
  wrapper.append(card)
  container.replaceChildren(wrapper)
}

/** Owns the current application root and its document styles. */
export class UiRenderer implements UiRendererService {
  private current: RendererMount | undefined
  private disposed = false

  constructor(private readonly ctx: Context) {}

  mount(container: HTMLElement): () => void {
    if (this.disposed) throw new Error('renderer: cannot mount a disposed renderer')
    if (this.current !== undefined) throw new Error('renderer: application is already mounted')
    const page = container.ownerDocument
    const mounted: RendererMount = {
      container,
      styles: new DocumentStyles(page.head, this.ctx.modules),
      errors: new RootErrorCapture((error) => { this.scheduleRecovery(mounted, error) }),
      recoveryAttempts: 0,
      lastRecoveryAt: 0,
    }
    this.current = mounted
    try {
      mounted.styles.mount()
      const Portal = createDocumentPortal(page)
      mounted.releaseDocumentProps = this.ctx.slots.provideRoot({
        props: { useDocumentPortal: () => Portal, useDocumentViewport: bindDocumentViewport(page) },
      })
      const root = mountApp(container, buildRenderApp({ ctx: this.ctx }), mounted.errors)
      if (this.current !== mounted) {
        mounted.errors.run(() => { root.unmount() })
        throw new Error('renderer: disposed during application mount')
      }
      mounted.root = root
    } catch (error) {
      try {
        this.unmount(mounted)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'renderer: mount and cleanup failed', { cause: error })
      }
      throw error
    }
    return () => { this.unmount(mounted) }
  }

  /** Attempt bounded automatic recovery after a post-mount uncaught React root error, falling back to an actionable reload card. */
  private scheduleRecovery(mounted: RendererMount, error: unknown): void {
    if (this.disposed || this.current !== mounted || mounted.releasing) return
    if (mounted.recoveryTimer !== undefined) return
    const now = Date.now()
    if (now - mounted.lastRecoveryAt > RECOVERY_WINDOW_MS) {
      mounted.recoveryAttempts = 0
    }
    mounted.lastRecoveryAt = now
    if (mounted.recoveryAttempts >= MAX_AUTO_RECOVERY_ATTEMPTS) {
      renderRecoveryFallback(mounted.container, error)
      return
    }
    mounted.recoveryAttempts += 1
    mounted.recoveryTimer = setTimeout(() => {
      mounted.recoveryTimer = undefined
      if (this.disposed || this.current !== mounted || mounted.releasing) return
      try {
        if (mounted.root !== undefined) {
          try { mounted.errors.run(() => { mounted.root?.unmount() }) } catch { /* Previous root already failed. */ }
          mounted.root = undefined
        }
        mounted.container.replaceChildren()
        mounted.root = mountApp(mounted.container, buildRenderApp({ ctx: this.ctx }), mounted.errors)
      } catch (recoveryError) {
        if (mounted.recoveryAttempts >= MAX_AUTO_RECOVERY_ATTEMPTS) {
          renderRecoveryFallback(mounted.container, recoveryError)
        } else {
          this.scheduleRecovery(mounted, recoveryError)
        }
      }
    }, RECOVERY_DELAY_MS)
  }

  /** Close the renderer and release its current root and styles. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.current !== undefined) this.unmount(this.current)
  }

  private unmount(mounted: RendererMount): void {
    if (this.current !== mounted || mounted.releasing) return
    mounted.releasing = true
    if (mounted.recoveryTimer !== undefined) {
      clearTimeout(mounted.recoveryTimer)
      mounted.recoveryTimer = undefined
    }
    const failures: unknown[] = []
    try {
      const root = mounted.root
      if (root !== undefined) mounted.errors.run(() => { root.unmount() })
    } catch (error) {
      failures.push(error)
    }
    try {
      try {
        mounted.releaseDocumentProps?.()
      } finally {
        mounted.styles.dispose()
      }
    } catch (error) {
      failures.push(error)
    } finally {
      this.current = undefined
    }
    if (failures.length > 0) throw new AggregateError(failures, 'renderer: unmount cleanup failed')
  }
}
