// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import { HarnessHandoffItem, compactHandoffTokens } from '../src/client/chat/HarnessHandoffItem.tsx'
import { harnessDisplayName, harnessProviderName } from '../src/client/chat/harness-label.ts'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { zh } from '../src/client/locale.ts'
import { unusedImageLoader } from './reasoning-component-fixture.tsx'

afterEach(cleanup)

const t: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)

function handoff(over: Partial<Extract<ChatNode<'harness-handoff'>['data'], { kind: 'harness-handoff' }>> = {}) {
  const data = {
    kind: 'harness-handoff' as const,
    seq: 4,
    time: 4_000,
    fromHarnessId: 'antigravity',
    toHarnessId: 'codex',
    coveredFromSeq: 1,
    coveredThroughSeq: 3,
    estimatedTokens: 4_200,
    summaryDigest: 'Earlier turns implemented OAuth.',
    changedFiles: ['src/auth/oauth.ts', 'tests/auth.spec.ts'],
    ...over,
  }
  const node: ChatNode<'harness-handoff'> = {
    key: 'fixture:handoff', id: '4', target: 'chat', kind: 'harness-handoff',
    anchorSeq: 4, visibility: 'visible', location: { kind: 'session' }, data,
  }
  return node
}

describe('HarnessHandoffItem', () => {
  it('renders a collapsed handoff banner with harness names and compact tokens', () => {
    const view = render(<HarnessHandoffItem node={handoff()} t={t} />)
    expect(view.getByText('已从 Antigravity 交接上下文至 Codex')).toBeTruthy()
    expect(view.getByText('4.2k tokens')).toBeTruthy()
    expect(view.queryByText('Earlier turns implemented OAuth.')).toBeNull()
  })

  it('expands to show the digest and changed files', () => {
    const view = render(<HarnessHandoffItem node={handoff()} t={t} />)
    fireEvent.click(view.getByText('已从 Antigravity 交接上下文至 Codex'))
    expect(view.getByText('Earlier turns implemented OAuth.')).toBeTruthy()
    expect(view.getByText('变更文件（2）')).toBeTruthy()
    expect(view.getByText('src/auth/oauth.ts')).toBeTruthy()
    expect(view.getByText('tests/auth.spec.ts')).toBeTruthy()
  })

  it('omits the changed-files section when none changed and formats small token counts', () => {
    const view = render(<HarnessHandoffItem node={handoff({ estimatedTokens: 950, changedFiles: [] })} t={t} />)
    expect(view.getByText('950 tokens')).toBeTruthy()
    fireEvent.click(view.getByText('已从 Antigravity 交接上下文至 Codex'))
    expect(view.queryByText(/变更文件/)).toBeNull()
    expect(compactHandoffTokens(1_000)).toBe('1k')
    expect(compactHandoffTokens(4_200)).toBe('4.2k')
  })
})

describe('harness labels', () => {
  it('names built-in and unknown harnesses', () => {
    expect(harnessDisplayName('antigravity')).toBe('Antigravity')
    expect(harnessDisplayName('codex')).toBe('Codex')
    expect(harnessDisplayName('claude')).toBe('Claude Code')
    expect(harnessDisplayName('dsh')).toBe('DSH Native')
    expect(harnessDisplayName('custom')).toBe('custom')
    expect(harnessProviderName('deepseek-official')).toBeUndefined()
    expect(harnessProviderName('harness:antigravity')).toBe('Antigravity')
    expect(harnessProviderName('harness:custom')).toBe('custom')
    expect(harnessProviderName('harness:')).toBeUndefined()
  })
})

describe('AssistantNodeView harness badge', () => {
  const assistantNode = (provider: string, groupPartName?: string) => {
    const finalNode = {
      kind: 'assistant' as const,
      seq: 2,
      time: 2_000,
      turn: 1,
      step: 1,
      blocks: [{ kind: 'text' as const, text: 'Answer' }],
      providerMetadata: { provider, model: 'default' },
    }
    const data = {
      status: 'settled' as const,
      turn: 1,
      step: 1,
      blocks: finalNode.blocks,
      time: 2_000,
      finalNode,
    }
    const node: ChatNode<'assistant-step'> = {
      key: 'fixture:assistant', id: '2', target: 'chat', kind: 'assistant-step',
      anchorSeq: 2, visibility: 'visible', location: { kind: 'session' }, data,
    }
    const props = {
      node,
      groupPart: groupPartName,
      t,
      renderSlot: () => null,
      useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
      useGroupAction: () => ({ current: null }),
      usePresentation: (selector: (policy: { readonly foldedReplies: 'all' }) => unknown) => selector({ foldedReplies: 'all' }),
      useTurnData: () => undefined,
      loadImage: unusedImageLoader,
      useContextMenu: () => ({ getTriggerProps: () => ({}) }),
      sessionId: 's1',
      resolveFilePath: (path: string) => path,
      openFile: () => {},
      fileMentions: () => undefined,
    } as unknown as Parameters<typeof AssistantNodeView>[0]
    return props
  }

  it('shows the harness badge for external harness providers only', () => {
    const view = render(<AssistantNodeView {...assistantNode('harness:antigravity')} />)
    expect(view.getByText('Antigravity')).toBeTruthy()
    expect(view.container.querySelector('[data-harness-badge="harness:antigravity"]')).not.toBeNull()
    view.rerender(<AssistantNodeView {...assistantNode('deepseek-official')} />)
    expect(view.queryByText('Antigravity')).toBeNull()
    expect(view.container.querySelector('[data-harness-badge]')).toBeNull()
  })

  it('keeps the harness badge off the reasoning group part', () => {
    const view = render(<AssistantNodeView {...assistantNode('harness:claude', 'reasoning')} />)
    expect(view.queryByText('Claude Code')).toBeNull()
    expect(view.queryByText('Answer')).toBeNull()
  })
})
