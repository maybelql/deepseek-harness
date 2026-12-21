/** PowerPoint editor: slide thumbnails, scaled canvas, inline text editing, and speaker notes. */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconChevronUpOutlineRegular,
  IconCopyOutlineRegular, IconPlusOutlineRegular, IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EditableContent } from './EditableContent.tsx'
import { pptxRunsHtml } from './rich-text.ts'
import type {
  OfficeComment, PptxElement, PptxImageElement, PptxPresentationModel, PptxShapeElement, PptxSlide,
  PptxTableElement, PptxTextRun,
} from './ooxml/index.ts'
import type { CommentAnchor, FocusCommentRequest } from './types.ts'
import css from './PptEditorView.module.css'

const BASE_WIDTH = 960
const BASE_ASPECT = 16 / 9

let localIdCounter = 0
function createLocalId(prefix: string): string {
  localIdCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${localIdCounter.toString(36)}`
}

/** Props for the PowerPoint view. */
export interface PptEditorViewProps {
  readonly t: TranslateNS<'officeEditor'>
  readonly model: PptxPresentationModel
  readonly comments: readonly OfficeComment[]
  readonly activeCommentId: string | null
  readonly focusComment: FocusCommentRequest | null
  readonly onModelChange: (model: PptxPresentationModel) => void
  readonly onSelectAnchor: (anchor: CommentAnchor) => void
  readonly onOpenComment: (commentId: string) => void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function slideNumbersIn(text: string): readonly number[] {
  const numbers: number[] = []
  for (const pattern of [/slide\s*[-_:#/]*\s*(\d+)/giu, /幻灯片\s*(\d+)/gu]) {
    let match = pattern.exec(text)
    while (match !== null) {
      const number = Number(match[1])
      if (Number.isFinite(number)) numbers.push(number)
      match = pattern.exec(text)
    }
  }
  return numbers
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/**
 * Resolve which slide a comment anchor refers to.
 * @param comment - comment with anchor label and reference.
 * @param slides - presentation slides in display order.
 * @returns the matching slide, if any.
 */
export function slideForComment(comment: OfficeComment, slides: readonly PptxSlide[]): PptxSlide | undefined {
  const ref = comment.anchorRef
  if (ref.startsWith('slide:')) {
    const id = ref.slice('slide:'.length)
    const direct = slides.find(slide => slide.id === id)
    if (direct !== undefined) return direct
  }
  const direct = slides.find(slide =>
    ref === slide.id || (slide.slidePath !== '' && (ref === slide.slidePath || ref.includes(slide.slidePath) || baseName(ref) === baseName(slide.slidePath))))
  if (direct !== undefined) return direct
  const elementMatch = slides.find(slide => slide.elements.some(element =>
    ref === element.id || ref.endsWith(`:${element.id}`) || ref.endsWith(`/${element.id}`) || ref.endsWith(`#${element.id}`)))
  if (elementMatch !== undefined) return elementMatch
  for (const number of slideNumbersIn(ref)) {
    const match = slides.find(slide => slide.slideNumber === number)
    if (match !== undefined) return match
  }
  for (const number of slideNumbersIn(comment.anchorLabel)) {
    const match = slides.find(slide => slide.slideNumber === number)
    if (match !== undefined) return match
  }
  return undefined
}

function slideTitle(slide: PptxSlide): string {
  const shapes = slide.elements.filter((element): element is PptxShapeElement => element.kind === 'shape' && element.text.trim() !== '')
  const title = shapes.find(shape => shape.isTitle === true) ?? shapes[0]
  return title === undefined ? '' : title.text.trim().replace(/\s+/gu, ' ')
}

function slideAnchor(slide: PptxSlide, t: TranslateNS<'officeEditor'>): CommentAnchor {
  const title = slideTitle(slide)
  return {
    anchorRef: `slide:${slide.id}`,
    anchorLabel: t('ppt.slideAnchor', { number: slide.slideNumber }),
    ...(title === '' ? {} : { quote: title }),
  }
}

function elementName(element: PptxElement, t: TranslateNS<'officeEditor'>): string {
  if (element.kind === 'shape') return element.name !== '' ? element.name : t('ppt.shapeName')
  if (element.kind === 'image') return element.alt !== undefined && element.alt !== '' ? element.alt : t('ppt.imageName')
  return t('ppt.tableName')
}

function elementAnchor(
  slide: PptxSlide, element: PptxElement, quote: string, t: TranslateNS<'officeEditor'>,
): CommentAnchor {
  const name = elementName(element, t)
  const anchorLabel = t('ppt.slideElementAnchor', { number: slide.slideNumber, name })
  return {
    anchorRef: `slide:${slide.id}`,
    anchorLabel,
    ...(quote === '' ? {} : { quote }),
    x: clamp(element.xPct + Math.max(element.wPct, 1), 1, 99),
    y: clamp(element.yPct, 1, 99),
  }
}

function renumber(slides: readonly PptxSlide[]): PptxSlide[] {
  return slides.map((slide, index) => slide.slideNumber === index + 1 ? slide : { ...slide, slideNumber: index + 1 })
}

function nextSlidePath(slides: readonly PptxSlide[]): string {
  let max = slides.length
  for (const slide of slides) {
    const match = /slide(\d+)\.xml$/iu.exec(slide.slidePath)
    if (match !== null) {
      const value = Number(match[1])
      if (Number.isFinite(value)) max = Math.max(max, value)
    }
  }
  return `ppt/slides/slide${String(max + 1)}.xml`
}

function cloneElement(element: PptxElement): PptxElement {
  const id = createLocalId('el')
  if (element.kind === 'shape') {
    const copy: PptxShapeElement = { ...element, id, runs: element.runs.map(run => ({ ...run })) }
    return copy
  }
  if (element.kind === 'image') {
    const copy: PptxImageElement = { ...element, id }
    return copy
  }
  const copy: PptxTableElement = { ...element, id, rows: element.rows.map(row => [...row]) }
  return copy
}

function cloneShapeRuns(element: PptxShapeElement, text: string): readonly PptxTextRun[] {
  const first = element.runs[0]
  return [first === undefined ? { text } : { ...first, text }]
}

function pinPosition(comment: OfficeComment, slide: PptxSlide): { readonly x: number; readonly y: number } {
  if (comment.x !== undefined && comment.y !== undefined && Number.isFinite(comment.x) && Number.isFinite(comment.y)) {
    const normalize = (value: number): number => value >= 0 && value <= 1 ? value * 100 : value
    return { x: clamp(normalize(comment.x), 1, 99), y: clamp(normalize(comment.y), 1, 99) }
  }
  const element = slide.elements.find(item =>
    comment.anchorRef === item.id || comment.anchorRef.endsWith(`:${item.id}`) || comment.anchorRef.endsWith(`/${item.id}`))
  if (element !== undefined) {
    return {
      x: clamp(element.xPct + Math.max(element.wPct, 1), 1, 99),
      y: clamp(element.yPct, 1, 99),
    }
  }
  return { x: 95, y: 6 }
}

function joinClasses(...values: readonly (string | false | undefined)[]): string {
  return values.filter((value): value is string => typeof value === 'string' && value !== '').join(' ')
}

/**
 * Render the PowerPoint slide navigator, responsive canvas, and speaker notes editor.
 * @param props - presentation model, comments, selection, and change callbacks.
 * @returns the PowerPoint editing surface.
 */
export function PptEditorView(props: PptEditorViewProps): ReactNode {
  const { t, model, comments, activeCommentId, focusComment } = props
  const [activeSlideId, setActiveSlideId] = useState<string>(() => model.slides[0]?.id ?? '')
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null)
  const [notesOpen, setNotesOpen] = useState(true)
  const [scale, setScale] = useState(1)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const latestModelRef = useRef(model)
  useEffect(() => { latestModelRef.current = model }, [model])
  const focusDataRef = useRef({ model, comments })
  focusDataRef.current = { model, comments }
  const initialAnchorRef = useRef(false)

  const ratio = model.slideWidthEmu > 0 && model.slideHeightEmu > 0
    ? model.slideWidthEmu / model.slideHeightEmu
    : BASE_ASPECT
  const baseHeight = BASE_WIDTH / ratio
  const slides = model.slides
  const activeSlide = slides.find(slide => slide.id === activeSlideId) ?? slides[0]

  useEffect(() => {
    if (initialAnchorRef.current) return
    const initial = latestModelRef.current.slides[0]
    if (initial === undefined) return
    initialAnchorRef.current = true
    props.onSelectAnchor(slideAnchor(initial, t))
  }, [props, t])

  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return
    const measure = (): void => {
      const rect = stage.getBoundingClientRect()
      const availableWidth = Math.max(120, rect.width - 40)
      const availableHeight = Math.max(80, rect.height - 40)
      const next = Math.min(availableWidth / BASE_WIDTH, availableHeight / baseHeight)
      setScale(Number.isFinite(next) && next > 0 ? next : 0.25)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => { window.removeEventListener('resize', measure) }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    return () => { observer.disconnect() }
  }, [baseHeight])

  useEffect(() => {
    if (focusComment === null) return
    const data = focusDataRef.current
    const comment = data.comments.find(item => item.id === focusComment.commentId)
    if (comment === undefined) return
    const target = slideForComment(comment, data.model.slides)
    if (target === undefined) return
    setActiveSlideId(target.id)
    const element = target.elements.find(item =>
      comment.anchorRef === item.id || comment.anchorRef.endsWith(`:${item.id}`) || comment.anchorRef.endsWith(`/${item.id}`))
    setSelectedElementId(element?.id ?? null)
  }, [focusComment])

  const applyModel = (next: PptxPresentationModel): void => {
    latestModelRef.current = next
    props.onModelChange(next)
  }

  const updateElement = (slideId: string, elementId: string, transform: (element: PptxElement) => PptxElement): void => {
    const current = latestModelRef.current
    applyModel({
      ...current,
      slides: current.slides.map(slide => slide.id !== slideId
        ? slide
        : { ...slide, elements: slide.elements.map(element => element.id === elementId ? transform(element) : element) }),
    })
  }

  const insertSlides = (created: readonly PptxSlide[], anchorSlideId: string): void => {
    const current = latestModelRef.current
    const index = current.slides.findIndex(slide => slide.id === anchorSlideId)
    const insertAt = index < 0 ? current.slides.length : index + 1
    const nextSlides = renumber([
      ...current.slides.slice(0, insertAt),
      ...created,
      ...current.slides.slice(insertAt),
    ])
    applyModel({ ...current, slides: nextSlides })
    const selected = nextSlides[insertAt] ?? nextSlides[0]
    if (selected !== undefined) {
      setActiveSlideId(selected.id)
      setSelectedElementId(null)
      props.onSelectAnchor(slideAnchor(selected, t))
    }
  }

  const addSlide = (): void => {
    const current = latestModelRef.current
    const slide: PptxSlide = {
      id: createLocalId('slide'),
      slideNumber: 0,
      slidePath: nextSlidePath(current.slides),
      elements: [],
      notes: '',
    }
    insertSlides([slide], activeSlide?.id ?? '')
  }

  const duplicateSlide = (): void => {
    if (activeSlide === undefined) return
    const current = latestModelRef.current
    const slide: PptxSlide = {
      id: createLocalId('slide'),
      slideNumber: 0,
      slidePath: nextSlidePath(current.slides),
      ...(activeSlide.backgroundColor === undefined ? {} : { backgroundColor: activeSlide.backgroundColor }),
      elements: activeSlide.elements.map(cloneElement),
      notes: activeSlide.notes,
    }
    insertSlides([slide], activeSlide.id)
  }

  const deleteSlide = (): void => {
    if (activeSlide === undefined) return
    const current = latestModelRef.current
    if (current.slides.length <= 1) return
    const index = current.slides.findIndex(slide => slide.id === activeSlide.id)
    const nextSlides = renumber(current.slides.filter(slide => slide.id !== activeSlide.id))
    applyModel({ ...current, slides: nextSlides })
    const fallback = nextSlides[Math.min(Math.max(index, 0), nextSlides.length - 1)] ?? nextSlides[0]
    if (fallback !== undefined) {
      setActiveSlideId(fallback.id)
      setSelectedElementId(null)
      props.onSelectAnchor(slideAnchor(fallback, t))
    }
  }

  const moveSlide = (delta: -1 | 1): void => {
    if (activeSlide === undefined) return
    const current = latestModelRef.current
    const index = current.slides.findIndex(slide => slide.id === activeSlide.id)
    const target = index + delta
    if (index < 0 || target < 0 || target >= current.slides.length) return
    const copy = [...current.slides]
    const [moved] = copy.splice(index, 1)
    if (moved === undefined) return
    copy.splice(target, 0, moved)
    applyModel({ ...current, slides: renumber(copy) })
  }

  const selectSlide = (slide: PptxSlide): void => {
    setActiveSlideId(slide.id)
    setSelectedElementId(null)
    props.onSelectAnchor(slideAnchor(slide, t))
  }

  const activeComment = comments.find(comment => comment.id === activeCommentId)
  const activeCommentSlide = activeComment === undefined ? undefined : slideForComment(activeComment, slides)
  const activeCommentElementId = activeSlide !== undefined && activeCommentSlide?.id === activeSlide.id && activeComment !== undefined
    ? activeSlide.elements.find(element =>
      activeComment.anchorRef === element.id || activeComment.anchorRef.endsWith(`:${element.id}`)
      || activeComment.anchorRef.endsWith(`/${element.id}`))?.id ?? null
    : null
  const activeIndex = activeSlide === undefined ? -1 : slides.findIndex(slide => slide.id === activeSlide.id)
  const slideComments = activeSlide === undefined
    ? []
    : comments.filter(comment => slideForComment(comment, slides)?.id === activeSlide.id)

  const scaledWidth = BASE_WIDTH * scale
  const scaledHeight = baseHeight * scale
  const slideStyle: CSSProperties = {
    width: `${String(BASE_WIDTH)}px`,
    height: `${String(baseHeight)}px`,
    transform: `scale(${String(scale)})`,
    backgroundColor: activeSlide?.backgroundColor ?? '#ffffff',
  }

  return (
    <div className={css.view} data-office-ppt-editor>
      <div className={css.workspace}>
        <aside className={css.sidebar} aria-label={t('ppt.slides')}>
          <div className={css.sidebarHeader}>
            <span className={css.sidebarTitle}>{t('ppt.slides')}</span>
            <span className={css.slideCount}>{slides.length}</span>
          </div>
          <div className={css.slideActions}>
            <button type="button" className={css.iconButton} title={t('ppt.addSlide')} aria-label={t('ppt.addSlide')}
              onClick={addSlide}>
              <IconPlusOutlineRegular size={15} />
            </button>
            <button type="button" className={css.iconButton} title={t('ppt.duplicateSlide')}
              aria-label={t('ppt.duplicateSlide')} disabled={activeSlide === undefined} onClick={duplicateSlide}>
              <IconCopyOutlineRegular size={15} />
            </button>
            <button type="button" className={css.iconButton} title={t('ppt.deleteSlide')}
              aria-label={t('ppt.deleteSlide')} disabled={activeSlide === undefined || slides.length <= 1}
              onClick={deleteSlide}>
              <IconTrashOutlineRegular size={15} />
            </button>
            <button type="button" className={css.iconButton} title={t('ppt.moveUp')} aria-label={t('ppt.moveUp')}
              disabled={activeIndex <= 0} onClick={() => { moveSlide(-1) }}>
              <IconChevronUpOutlineRegular size={15} />
            </button>
            <button type="button" className={css.iconButton} title={t('ppt.moveDown')} aria-label={t('ppt.moveDown')}
              disabled={activeIndex < 0 || activeIndex >= slides.length - 1} onClick={() => { moveSlide(1) }}>
              <IconChevronDownOutlineRegular size={15} />
            </button>
          </div>
          <ol className={css.thumbList}>
            {slides.map(slide => {
              const title = slideTitle(slide)
              const count = comments.filter(comment => slideForComment(comment, slides)?.id === slide.id).length
              const active = slide.id === activeSlide?.id
              return (
                <li key={slide.id} className={css.thumbItem}>
                  <button type="button" className={active ? `${css.thumb} ${css.thumbActive}` : css.thumb}
                    aria-current={active ? 'true' : undefined}
                    aria-label={t('ppt.slideNumber', { number: slide.slideNumber })}
                    onClick={() => { selectSlide(slide) }}>
                    <span className={css.thumbNumber}>{slide.slideNumber}</span>
                    <span className={css.thumbPreview}>
                      <span className={css.thumbText}>{title === '' ? t('ppt.emptySlide') : title}</span>
                      {count > 0 && <span className={css.thumbBadge} title={t('comments.count', { count })}>{count}</span>}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        </aside>

        <div className={css.center}>
          <div className={css.stage} ref={stageRef}>
            {activeSlide === undefined
              ? <p className={css.noSlides}>{t('ppt.noSlides')}</p>
              : (
                <div className={css.canvasFrame} style={{ width: `${String(scaledWidth)}px`, height: `${String(scaledHeight)}px` }}>
                  <div className={css.slide} style={slideStyle} role="presentation" aria-label={t('ppt.canvasLabel')}
                    onClick={() => {
                      setSelectedElementId(null)
                      props.onSelectAnchor(slideAnchor(activeSlide, t))
                    }}>
                    {activeSlide.elements.map(element => {
                      if (element.kind === 'shape') {
                        const firstRun = element.runs[0]
                        const fontSizePt = firstRun?.fontSizePt ?? (element.isTitle === true ? 28 : 18)
                        const style: CSSProperties = {
                          left: `${String(element.xPct)}%`,
                          top: `${String(element.yPct)}%`,
                          width: `${String(element.wPct)}%`,
                          height: `${String(element.hPct)}%`,
                          backgroundColor: element.fillColor ?? 'transparent',
                          textAlign: element.align ?? (element.isTitle === true ? 'center' : 'left'),
                          color: firstRun?.color ?? '#1f2328',
                          fontSize: `${String(clamp(fontSizePt, 6, 200) * 96 / 72)}px`,
                          fontWeight: firstRun?.bold === true ? 600 : 400,
                          fontStyle: firstRun?.italic === true ? 'italic' : 'normal',
                        }
                        return (
                          <div key={element.id} className={joinClasses(css.shape,
                            selectedElementId === element.id ? css.elementSelected : undefined,
                            activeCommentElementId === element.id ? css.elementCommented : undefined)}
                            style={style} data-slide-element-id={element.id}
                            onClick={(event) => {
                              event.stopPropagation()
                              setSelectedElementId(element.id)
                              props.onSelectAnchor(elementAnchor(activeSlide, element, element.text, t))
                            }}>
                            <EditableContent
                              text={element.text}
                              html={pptxRunsHtml(element.runs, element.text)}
                              className={css.shapeText}
                              ariaLabel={t('ppt.slideElementAnchor', { number: activeSlide.slideNumber, name: elementName(element, t) })}
                              placeholder={t('ppt.placeholder')}
                              onFocus={() => {
                                setSelectedElementId(element.id)
                                props.onSelectAnchor(elementAnchor(activeSlide, element, element.text, t))
                              }}
                              onInput={(text) => {
                                updateElement(activeSlide.id, element.id, current => {
                                  if (current.kind !== 'shape') return current
                                  return { ...current, text, runs: cloneShapeRuns(current, text) }
                                })
                              }}
                            />
                          </div>
                        )
                      }
                      if (element.kind === 'image') {
                        return (
                          <div key={element.id}
                            className={joinClasses(css.imageElement,
                              selectedElementId === element.id ? css.elementSelected : undefined,
                              activeCommentElementId === element.id ? css.elementCommented : undefined)}
                            style={{
                              left: `${String(element.xPct)}%`, top: `${String(element.yPct)}%`,
                              width: `${String(element.wPct)}%`, height: `${String(element.hPct)}%`,
                            }}
                            data-slide-element-id={element.id}
                            tabIndex={0}
                            onClick={(event) => {
                              event.stopPropagation()
                              setSelectedElementId(element.id)
                              props.onSelectAnchor(elementAnchor(activeSlide, element, element.alt ?? '', t))
                            }}>
                            <img className={css.image} src={element.dataUrl} alt={element.alt ?? ''} draggable={false} />
                          </div>
                        )
                      }
                      return (
                        <div key={element.id}
                          className={joinClasses(css.tableElement,
                            selectedElementId === element.id ? css.elementSelected : undefined,
                            activeCommentElementId === element.id ? css.elementCommented : undefined)}
                          style={{
                            left: `${String(element.xPct)}%`, top: `${String(element.yPct)}%`,
                            width: `${String(element.wPct)}%`, height: `${String(element.hPct)}%`,
                          }}
                          data-slide-element-id={element.id}
                          onClick={(event) => { event.stopPropagation() }}>
                          <table className={css.slideTable}>
                            <tbody>
                              {element.rows.map((row, rowIndex) => (
                                <tr key={`${element.id}-r${String(rowIndex)}`}>
                                  {row.map((cell, colIndex) => (
                                    <td key={`${element.id}-${String(rowIndex)}-${String(colIndex)}`}>
                                      <EditableContent
                                        text={cell}
                                        html={pptxRunsHtml([], cell)}
                                        className={css.tableText}
                                        ariaLabel={t('ppt.slideElementAnchor', {
                                          number: activeSlide.slideNumber, name: elementName(element, t),
                                        })}
                                        onFocus={() => {
                                          setSelectedElementId(element.id)
                                          props.onSelectAnchor(elementAnchor(activeSlide, element, cell, t))
                                        }}
                                        onInput={(text) => {
                                          updateElement(activeSlide.id, element.id, current => {
                                            if (current.kind !== 'table') return current
                                            return {
                                              ...current,
                                              rows: current.rows.map((currentRow, r) => r === rowIndex
                                                ? currentRow.map((value, c) => c === colIndex ? text : value)
                                                : currentRow),
                                            }
                                          })
                                        }}
                                      />
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )
                    })}
                    {slideComments.map((comment, index) => {
                      const position = pinPosition(comment, activeSlide)
                      const active = comment.id === activeCommentId
                      return (
                        <button key={comment.id} type="button"
                          className={joinClasses(css.pin, active ? css.pinActive : undefined,
                            comment.resolved === true ? css.pinResolved : undefined)}
                          style={{ left: `${String(position.x)}%`, top: `${String(position.y)}%` }}
                          aria-label={t('ppt.commentPin', { label: comment.anchorLabel })}
                          title={t('ppt.commentPin', { label: comment.anchorLabel })}
                          data-comment-pin={comment.id}
                          onClick={(event) => {
                            event.stopPropagation()
                            props.onOpenComment(comment.id)
                          }}>
                          {index + 1}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
          </div>

          {activeSlide !== undefined && (
            <div className={css.notes}>
              <button type="button" className={css.notesToggle} aria-expanded={notesOpen}
                onClick={() => { setNotesOpen(open => !open) }}>
                {notesOpen ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
                <span>{t('ppt.notes')}</span>
              </button>
              {notesOpen && (
                <textarea className={css.notesInput} value={activeSlide.notes}
                  aria-label={t('ppt.notes')} placeholder={t('ppt.notesPlaceholder')}
                  onChange={(event) => {
                    const notes = event.target.value
                    const current = latestModelRef.current
                    applyModel({
                      ...current,
                      slides: current.slides.map(slide => slide.id === activeSlide.id ? { ...slide, notes } : slide),
                    })
                  }} />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
