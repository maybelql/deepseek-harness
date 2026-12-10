// @vitest-environment jsdom
/** The placeholder section renders its localized title and intro in every shipped language. */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { ComponentProps } from 'react'
import { allowAllAccess, contextMenuHook, makeTranslate, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { HarnessHubSection } from '../src/client/HarnessHubSection.tsx'
import { en, zh, ja, es, fr, de, ru, pt, type HarnessHubKey } from '../src/client/locales.ts'

afterEach(cleanup)

/** Hand-built props for one section render: framework seats stubbed, translate bound to the dictionary. */
function sectionProps(dictionary: Record<HarnessHubKey, string>): ComponentProps<typeof HarnessHubSection> {
  const unusedHook = (): never => { throw new Error('This section does not read global slot sources') }
  return {
    close: () => {},
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(),
    ...themeHooks(),
    usePanelInfo: unusedHook, useWorkspaces: unusedHook, useSessions: unusedHook,
    useSessionStatus: unusedHook, useSessionRetainInfo: unusedHook,
    t: makeTranslate(dictionary),
  }
}

it.each([['en', en], ['zh', zh], ['ja', ja], ['es', es], ['fr', fr], ['de', de], ['ru', ru], ['pt', pt]] as const)(
  'renders the title and intro in %s', (language, dictionary) => {
    render(<HarnessHubSection {...sectionProps(dictionary)} />)
    expect(screen.getByRole('heading', { level: 2, name: dictionary.nav })).toBeTruthy()
    expect(screen.getByText(dictionary.sectionIntro)).toBeTruthy()
  },
)
