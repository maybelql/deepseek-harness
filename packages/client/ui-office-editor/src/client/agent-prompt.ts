/** Markdown handoff prompts sent to the Session Agent for document comments. */
import type { OfficeComment } from './ooxml/index.ts'
import type { OfficeFormat } from './types.ts'

const FORMAT_LABEL: Record<OfficeFormat, string> = {
  docx: 'Word document (.docx)',
  pptx: 'PowerPoint presentation (.pptx)',
  xlsx: 'Excel workbook (.xlsx)',
}

function quoteBlock(text: string): string {
  return text.split(/\r?\n/u).map(line => `> ${line}`).join('\n')
}

function commentSection(comment: OfficeComment, index: number): string {
  const lines = [
    `### ${index + 1}. ${comment.anchorLabel || comment.anchorRef}`,
    '',
    `- **Anchor:** \`${comment.anchorRef}\` (${comment.anchorLabel})`,
    `- **Status:** ${comment.resolved === true ? 'resolved' : 'open'}`,
    `- **Author:** ${comment.author}`,
  ]
  if (comment.quote !== undefined && comment.quote.trim() !== '') {
    lines.push('- **Quoted content:**', '', quoteBlock(comment.quote), '')
  }
  lines.push(`- **Instruction:** ${comment.text}`)
  return lines.join('\n')
}

/**
 * Build the Markdown prompt for one or more document review comments.
 * @param input - exact file path, format, and ordered comments to apply.
 * @returns Markdown that names the file, anchors, quotes, and requested changes.
 */
export function buildAgentPrompt(input: {
  readonly filePath: string
  readonly format: OfficeFormat
  readonly comments: readonly OfficeComment[]
}): string {
  const { filePath, format, comments } = input
  const lines = [
    'Please revise the Office document at the path below using the review comments.',
    '',
    `- **File:** \`${filePath}\``,
    `- **Document type:** ${FORMAT_LABEL[format]}`,
    `- **Comments:** ${comments.length}`,
    '',
  ]
  if (comments.length === 0) {
    lines.push(
      'No specific comments were provided. Review the document at the given path for clarity, consistency, and obvious errors, then save the improved file in place.',
    )
  } else {
    lines.push(
      'Apply each comment at its anchor location. Preserve the existing document structure and formatting unless a comment asks for a change.',
      '',
      '## Review comments',
      '',
      comments.map(commentSection).join('\n\n'),
      '',
      'After making the changes, save the updated file back to the same path. If a comment is ambiguous, make the smallest reasonable change and summarize what you changed.',
    )
  }
  return lines.join('\n')
}
