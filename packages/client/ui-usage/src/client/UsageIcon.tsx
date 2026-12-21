/** Decorative occupant for the usage analytics sidebar entry. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the one-stroke bar-chart glyph at the size the sidebar asks for; the
 * sidebar owns its accessible navigation label around the icon child.
 * @param props - the sidebar's icon share: the requested edge and whether the panel is selected.
 * @returns decorative bar-chart icon.
 */
export function UsageIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      strokeWidth={1}
      stroke="currentColor"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path vectorEffect="non-scaling-stroke" d="M2.25 13.25H13.75" />
      <path vectorEffect="non-scaling-stroke" d="M4.25 13.25V9.5" />
      <path vectorEffect="non-scaling-stroke" d="M8 13.25V5.75" />
      <path vectorEffect="non-scaling-stroke" d="M11.75 13.25V2.75" />
    </svg>
  )
}
