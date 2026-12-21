/** Office editor client plugin: extension-priority document renderer with editing, comments, and Agent handoff. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {} from '@deepseek-ai/dsh-office-editor-kit/remote'
import { OfficeEditorBody } from './OfficeEditorBody.tsx'
import { en, zh } from './locales.ts'
import type { OfficeEditorInjected } from './types.ts'

export type { OfficeEditorKey } from './locales.ts'
export type {
  CommentAnchor, OfficeDocumentRef, OfficeEditorInjected, OfficeFormat, ReadOfficeDocumentValue,
  SendToAgentResult, StatOfficeDocumentValue, WriteOfficeDocumentRequest, WriteOfficeDocumentValue,
} from './types.ts'

/** Required Client services for document registration, copy, and Remote operations. */
export const inject = ['slots', 'locale', 'documentPreviews', 'remote', 'remote.officeEditor', 'remote.session']

/** Dictionary namespace owned by this plugin. */
const NS = 'officeEditor'

/** Implementation identity shared by preview metadata and the keyed document body. */
const ID = '@deepseek-ai/dsh-client-ui-office-editor'

/**
 * Register the Office editor document renderer, its dictionary, and its keyed sidebar body.
 * @param ctx - Client context carrying the preview registry, slots, locale, and Remote operations.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, {
    zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en,
  }), 'ui-office-editor: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.documentPreviews.register({
    id: ID,
    extensions: ['docx', 'pptx', 'xlsx'],
    binaryExtensions: ['docx', 'pptx', 'xlsx'],
    priority: 'extension',
    title: () => t('title'),
    loading: 'renderer',
    wrap: false,
  }), 'ui-office-editor: document metadata')
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register({
    name: 'sidebar.right.tab.document',
    key: ID,
    locale: NS,
    inject: (): OfficeEditorInjected => ({
      readDocument: (file, signal) => {
        if (signal.aborted) return Promise.reject(signal.reason)
        return ctx.remote.officeEditor.readDocument({ sessionId: file.sessionId, path: file.path })
      },
      writeDocument: (request, signal) => {
        if (signal?.aborted) return Promise.reject(signal.reason)
        return ctx.remote.officeEditor.writeDocument(request)
      },
      statDocument: (file, signal) => {
        if (signal.aborted) return Promise.reject(signal.reason)
        return ctx.remote.officeEditor.statDocument({ sessionId: file.sessionId, path: file.path })
      },
      sendToAgent: async (sessionId, text) => {
        const controller = new AbortController()
        return await ctx.remote.session.prompt({
          requestId: brandString<SessionRequestId>(crypto.randomUUID()),
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, controller.signal)
      },
    }),
  }, OfficeEditorBody)), 'ui-office-editor: document body')
}
