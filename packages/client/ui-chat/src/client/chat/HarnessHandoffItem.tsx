import { memo, useCallback, useState } from 'react'
import { DisclosureRow, IconBranchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import { harnessDisplayName } from './harness-label.ts'
import css from './HarnessHandoffItem.module.css'

/**
 * Format an estimated token count for the handoff banner caption.
 * @param tokens - non-negative estimated token count.
 * @returns compact token count such as `950` or `4.2k`.
 */
export function compactHandoffTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens)
  return `${Math.round(tokens / 100) / 10}k`
}

/** Portable context handoff timeline banner between two harnesses. */
export const HarnessHandoffItem = memo(function HarnessHandoffItem({
  node, t,
}: Pick<ChatNodeViewProps<'harness-handoff'>, 'node' | 't'>) {
  const data = node.data
  const [open, setOpen] = useState(false)
  const toggle = useCallback(() => { setOpen(value => !value) }, [])
  const from = harnessDisplayName(data.fromHarnessId)
  const to = harnessDisplayName(data.toHarnessId)
  return (
    <div className={css.banner} data-from-harness={data.fromHarnessId} data-to-harness={data.toHarnessId}>
      <DisclosureRow
        className={css.root}
        icon={<IconBranchOutlineRegular size={14} />}
        chevronClassName={css.chevron}
        title={t('message.handoff.title', { from, to })}
        collapsedContent={(
          <>
            <span className={css.sep} aria-hidden />
            <span className={css.tokens}>{t('message.handoff.tokens', { tokens: compactHandoffTokens(data.estimatedTokens) })}</span>
          </>
        )}
        keepContentWhenOpen
        open={open}
        expandable
        expandOnRowClick
        onToggle={toggle}
      >
        <div className={css.body} data-harness-handoff-body>
          <div className={css.sectionLabel}>{t('message.handoff.summary')}</div>
          <pre className={css.digest}>{data.summaryDigest}</pre>
          {data.changedFiles.length > 0 && (
            <>
              <div className={css.sectionLabel}>{t('message.handoff.changedFiles', { count: data.changedFiles.length })}</div>
              <ul className={css.files}>
                {data.changedFiles.map(file => <li className={css.file} key={file}>{file}</li>)}
              </ul>
            </>
          )}
        </div>
      </DisclosureRow>
    </div>
  )
})
