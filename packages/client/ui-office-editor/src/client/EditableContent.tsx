/** Inline contenteditable text surface shared by Word and PowerPoint editing. */
import { useCallback, useEffect, useRef, type CSSProperties, type ReactNode } from 'react'

/** Props for one editable text surface. */
export interface EditableContentProps {
  /** Plain text used to compare external updates. */
  readonly text: string
  /** Safe HTML rendered initially and when external formatting changes. */
  readonly html: string
  /** Accessible label describing the edited object. */
  readonly ariaLabel: string
  /** Optional placeholder shown while the surface is empty. */
  readonly placeholder?: string | undefined
  /** Extra class from the owning view. */
  readonly className?: string | undefined
  /** Extra inline style from the owning view. */
  readonly style?: CSSProperties | undefined
  /** Suppress editing while saving or when the surface is read-only. */
  readonly readOnly?: boolean | undefined
  /** Report each text change with normalized plain text. */
  readonly onInput: (text: string) => void
  /** Notify focus so the owning view can track its active anchor. */
  readonly onFocus?: (() => void) | undefined
  /** Notify blur so the owning view can refresh its selected anchor. */
  readonly onBlur?: (() => void) | undefined
}

/**
 * Keep one contenteditable element in sync with external text without resetting the caret while typing.
 * @param props - text, initial HTML, labels, and change callbacks.
 * @returns the editable element.
 */
export function EditableContent(props: EditableContentProps): ReactNode {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const htmlRef = useRef(props.html)
  htmlRef.current = props.html
  const lastHtmlRef = useRef<string | null>(null)
  const mountedRef = useRef(false)

  const attach = useCallback((element: HTMLDivElement | null): void => {
    elementRef.current = element
    if (element === null || mountedRef.current) return
    mountedRef.current = true
    element.innerHTML = htmlRef.current
    lastHtmlRef.current = htmlRef.current
  }, [])

  useEffect(() => {
    const element = elementRef.current
    if (element === null || document.activeElement === element) return
    if (lastHtmlRef.current === props.html) return
    element.innerHTML = props.html
    lastHtmlRef.current = props.html
  }, [props.html])

  return (
    <div
      ref={attach}
      className={props.className}
      style={props.style}
      contentEditable={props.readOnly !== true}
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label={props.ariaLabel}
      data-placeholder={props.placeholder}
      data-empty={props.text === '' ? 'true' : undefined}
      spellCheck
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      onInput={(event) => {
        const next = (event.currentTarget.textContent ?? '').replaceAll('\u00a0', ' ')
        if (next !== props.text) props.onInput(next)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.currentTarget.blur()
      }}
    />
  )
}
