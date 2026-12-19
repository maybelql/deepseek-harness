/**
 * Registration: the Worktree review plugin keeps its Session panel section and
 * adds the right-Sidebar tab type, body, and guide entry behind the
 * `worktreeReview/inspectLane` access gate; disposing the plugin removes them.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { StaticRemoteAccess, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { SidebarRightTabRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import { WORKTREE_REVIEW_ID, WORKTREE_REVIEW_KIND, worktreeReviewDefinition } from '../src/client/definition.ts'
import { apply, inject } from '../src/client/index.ts'
import { WorktreeReviewDrawer } from '../src/client/WorktreeReviewDrawer.tsx'
import { en } from '../src/client/locales.ts'
import { apply as hostApply } from '../src/index.ts'

async function bench(allows = true) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  slots.register({
    name: 'root',
    children: {
      'conversation.session.panel.section': { kind: 'list', scope: 'session' },
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
    },
  } as never, () => null)
  const tabs = new SidebarRightTabRegistry(ctx)
  ctx.provide('sidebarRightTabs', tabs as never)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.provide('locale', locale)
  new TestRemote(ctx, { worktreeReview: {} })
  new StaticRemoteAccess(ctx, () => allows)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, tabs, fiber }
}

describe('ui-worktree-review apply', () => {
  it('registers the panel section, right-Sidebar tab body, and guide entry', async () => {
    const b = await bench()
    try {
      await vi.waitFor(() => { expect(b.tabs.entries()).toHaveLength(1) })
      const definition = b.tabs.entries()[0]!
      expect(definition).toMatchObject({ id: WORKTREE_REVIEW_ID, kind: WORKTREE_REVIEW_KIND })
      expect(definition.title('')).toBe(en['tab.title'])
      expect(definition.guide).toHaveLength(1)
      expect(definition.guide?.[0]).toMatchObject({ id: 'review', order: 40 })
      expect(definition.guide?.[0]?.title()).toBe(en['guide.title'])
      expect(definition.guide?.[0]?.description?.()).toBe(en['guide.description'])
      expect(b.tabs.guide()).toHaveLength(1)

      const section = b.slots.entries('conversation.session.panel.section')
      expect(section).toHaveLength(1)
      expect(section[0]!.options).toMatchObject({ id: 'worktree-review', order: 260 })
      expect(section[0]!.component).toBe(WorktreeReviewDrawer)

      const tab = b.slots.entries('sidebar.right.pane.tab')
      expect(tab).toHaveLength(1)
      expect(tab[0]!.options).toMatchObject({ key: WORKTREE_REVIEW_ID })
      expect(tab[0]!.locale).toBe('worktreeReview')
      expect(tab[0]!.component).toBe(WorktreeReviewDrawer)
    } finally {
      await b.fiber.dispose()
    }
    await vi.waitFor(() => { expect(b.tabs.entries()).toHaveLength(0) })
    expect(b.slots.entries('conversation.session.panel.section')).toHaveLength(0)
    expect(b.slots.entries('sidebar.right.pane.tab')).toHaveLength(0)
  })

  it('stays unregistered without the access grant', async () => {
    const b = await bench(false)
    try {
      await Promise.resolve()
      expect(b.tabs.entries()).toHaveLength(0)
      expect(b.slots.entries('conversation.session.panel.section')).toHaveLength(0)
      expect(b.slots.entries('sidebar.right.pane.tab')).toHaveLength(0)
    } finally {
      await b.fiber.dispose()
    }
  })

  it('keeps the host Loader entry inert', () => {
    hostApply()
  })

  it('declares its required services', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote', 'remote.worktreeReview', 'remoteAccess'])
  })

  it('builds a builtin definition for the tab kind', () => {
    const definition = worktreeReviewDefinition((key: string) => key)
    expect(definition.priority).toBe('builtin')
    expect(definition.patterns).toBeUndefined()
  })
})
