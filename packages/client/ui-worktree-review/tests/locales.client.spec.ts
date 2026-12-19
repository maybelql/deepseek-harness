/** Every shipped dictionary carries exactly the Worktree review key set with non-empty text and matching placeholders. */

import { describe, expect, it } from 'vitest'
import { de, en, es, fr, ja, NS, pt, ru, zh, type WorktreeReviewKey } from '../src/client/locales.ts'

const KEYS: readonly WorktreeReviewKey[] = [
  'title', 'tab.title', 'guide.title', 'guide.description',
  'refresh', 'loading', 'loadFailed', 'actionFailed', 'baseBranch', 'fileCount', 'allFiles',
  'file.added', 'file.modified', 'file.deleted', 'file.renamed',
  'mergeability.clean', 'mergeability.conflicts', 'mergeability.noChanges',
  'diff.loading', 'diff.error', 'diff.empty', 'diff.binary', 'diff.comment', 'diff.commentLine', 'diff.commentRange',
  'diff.selectLine', 'diff.lineNumber', 'diff.lineRange',
  'checkpoint.fromTurn', 'checkpoint.toTurn', 'checkpoint.apply', 'checkpoint.turn', 'checkpoint.restore',
  'checkpoint.restored',
  'review.title', 'review.summary', 'review.summaryPlaceholder', 'review.comments', 'review.noComments',
  'review.commentingOn', 'review.endLine', 'review.commentBody', 'review.commentBodyPlaceholder',
  'review.saveComment', 'review.removeComment', 'review.commentLabel', 'review.approve', 'review.requestChanges',
  'review.submitting', 'review.submitted',
  'model.title', 'model.harness', 'model.focus', 'model.focusPlaceholder', 'model.action', 'model.requesting',
  'model.started',
  'merge.title', 'merge.strategy', 'merge.strategy.squash', 'merge.strategy.merge-no-ff', 'merge.strategy.ff-only',
  'merge.strategy.cherry-pick', 'merge.strategy.apply-staged', 'merge.commitMessage', 'merge.commitMessagePlaceholder',
  'merge.cleanupWorktree', 'merge.action', 'merge.merging', 'merge.success', 'merge.conflictResult',
  'merge.dirtyTarget', 'merge.conflictFiles', 'merge.resolveConflicts', 'merge.resolving', 'merge.resolved',
  'cancel',
]

const DICTIONARIES: readonly [string, Record<WorktreeReviewKey, string>][] = [
  ['en', en], ['zh', zh], ['ja', ja], ['es', es], ['fr', fr], ['de', de], ['ru', ru], ['pt', pt],
]

function tokens(text: string): string[] {
  return (text.match(/\{\w+\}/gu) ?? []).sort()
}

describe('worktree review dictionaries', () => {
  it('uses the declared locale namespace', () => {
    expect(NS).toBe('worktreeReview')
  })

  it.each(DICTIONARIES)('carries exactly the declared keys with non-empty text: %s', (_language, dictionary) => {
    expect(Object.keys(dictionary).sort()).toEqual([...KEYS].sort())
    for (const key of KEYS) expect(dictionary[key].length).toBeGreaterThan(0)
  })

  it.each(DICTIONARIES)('keeps the English placeholder tokens in every message: %s', (_language, dictionary) => {
    for (const key of KEYS) expect(tokens(dictionary[key]), key).toEqual(tokens(en[key]))
  })
})
