import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { XMLParser } from 'fast-xml-parser'

/** A single parsed XML node. Trees are intentionally small and mutable for surgical edits. */
export interface XmlElementNode {
  readonly type: 'element'
  readonly name: string
  readonly attrs: Record<string, string>
  readonly children: XmlNode[]
}

export interface XmlTextNode {
  readonly type: 'text'
  readonly text: string
}

export interface XmlCommentNode {
  readonly type: 'comment'
  readonly text: string
}

export type XmlNode = XmlElementNode | XmlTextNode | XmlCommentNode

export interface Relationship {
  readonly id: string
  readonly type: string
  readonly target: string
  readonly targetMode?: string
}

export interface RelationshipInit {
  readonly id?: string
  readonly type: string
  readonly target: string
  readonly targetMode?: string
}

export interface ContentTypeOverride {
  readonly partName: string
  readonly contentType: string
}

export const RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
export const PACKAGE_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
export const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
export const WORDPROCESSING_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
export const DRAWINGML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
export const PRESENTATIONML_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
export const RELS_CONTENT_TYPE = 'application/vnd.openxmlformats-package.relationships+xml'

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  commentPropName: '#comment',
  cdataPropName: '#cdata',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
})

/** Parse an XML string into a list of top-level nodes. */
export function parseXmlDocument(xml: string): XmlNode[] {
  const raw: unknown = xmlParser.parse(xml)
  if (!Array.isArray(raw)) return []
  const nodes: XmlNode[] = []
  for (const item of raw) {
    const node = normalizeRawNode(item)
    if (node !== undefined) nodes.push(node)
  }
  return nodes
}

/** Parse an XML string and return its root element (or undefined when none exists). */
export function parseXmlRoot(xml: string | undefined): XmlElementNode | undefined {
  if (xml === undefined) return undefined
  for (const node of parseXmlDocument(xml)) {
    if (node.type === 'element') return node
  }
  return undefined
}

function normalizeRawNode(raw: unknown): XmlNode | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record['#text'] === 'string' && Object.keys(record).length === 1) {
    return { type: 'text', text: record['#text'] }
  }
  if ('#cdata' in record) {
    return { type: 'text', text: stringifyRawText(record['#cdata']) }
  }
  if ('#comment' in record) {
    return { type: 'comment', text: stringifyRawText(record['#comment']) }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === ':@' || key.startsWith('#')) continue
    if (!Array.isArray(value)) continue
    const attrs: Record<string, string> = {}
    const rawAttrs = record[':@']
    if (typeof rawAttrs === 'object' && rawAttrs !== null) {
      for (const [attrKey, attrValue] of Object.entries(rawAttrs as Record<string, unknown>)) {
        if (attrKey.startsWith('@_')) attrs[attrKey.slice(2)] = String(attrValue)
      }
    }
    const children: XmlNode[] = []
    for (const child of value) {
      const normalized = normalizeRawNode(child)
      if (normalized !== undefined) children.push(normalized)
    }
    return { type: 'element', name: key, attrs, children }
  }
  if (typeof record['#text'] === 'string') return { type: 'text', text: record['#text'] }
  return undefined
}

function stringifyRawText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw.map(stringifyRawText).join('')
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>
    if (typeof record['#text'] === 'string') return record['#text']
  }
  return ''
}

/** Create an XML element node. */
export function el(
  name: string,
  attrs: Record<string, string> = {},
  children: XmlNode[] = [],
): XmlElementNode {
  return { type: 'element', name, attrs, children }
}

/** Create an XML text node. */
export function textNode(text: string): XmlTextNode {
  return { type: 'text', text }
}

/** Look up an attribute by exact name, trying alternatives in order. */
export function getAttr(node: XmlElementNode, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = node.attrs[name]
    if (value !== undefined) return value
  }
  return undefined
}

/** Find an attribute by its local name regardless of namespace prefix (unprefixed attributes match too). */
export function getAttrByLocal(node: XmlElementNode, local: string): string | undefined {
  if (node.attrs[local] !== undefined) return node.attrs[local]
  for (const [key, value] of Object.entries(node.attrs)) {
    const colon = key.lastIndexOf(':')
    if (colon !== -1 && key.slice(colon + 1) === local) return value
  }
  return undefined
}

/** Find a prefixed attribute by its local name (never an unprefixed attribute). */
export function getPrefixedAttrByLocal(node: XmlElementNode, local: string): string | undefined {
  for (const [key, value] of Object.entries(node.attrs)) {
    const colon = key.lastIndexOf(':')
    if (colon !== -1 && key.slice(colon + 1) === local) return value
  }
  return undefined
}

export function setAttr(node: XmlElementNode, name: string, value: string): void {
  node.attrs[name] = value
}

export function deleteAttr(node: XmlElementNode, ...names: string[]): void {
  for (const name of names) delete node.attrs[name]
}

/** Return the local name of a possibly prefixed XML name. */
export function localName(name: string): string {
  const colon = name.lastIndexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

export function isElement(node: XmlNode): node is XmlElementNode {
  return node.type === 'element'
}

export function elementChildren(node: XmlElementNode): XmlElementNode[] {
  return node.children.filter(isElement)
}

/** Direct child elements with an exact tag name. */
export function childrenNamed(node: XmlElementNode, name: string): XmlElementNode[] {
  return elementChildren(node).filter(child => child.name === name)
}

/** Direct child elements whose local name matches. */
export function childrenByLocalName(node: XmlElementNode, local: string): XmlElementNode[] {
  return elementChildren(node).filter(child => localName(child.name) === local)
}

export function firstChild(node: XmlElementNode, name: string): XmlElementNode | undefined {
  return elementChildren(node).find(child => child.name === name)
}

export function firstChildByLocalName(node: XmlElementNode, local: string): XmlElementNode | undefined {
  return elementChildren(node).find(child => localName(child.name) === local)
}

/** Depth-first descendants matching an exact tag name. */
export function descendantsNamed(node: XmlElementNode, name: string): XmlElementNode[] {
  const result: XmlElementNode[] = []
  const visit = (current: XmlElementNode): void => {
    for (const child of elementChildren(current)) {
      if (child.name === name) result.push(child)
      visit(child)
    }
  }
  visit(node)
  return result
}

/** Depth-first descendants whose local name matches. */
export function descendantsByLocalName(node: XmlElementNode, local: string): XmlElementNode[] {
  const result: XmlElementNode[] = []
  const visit = (current: XmlElementNode): void => {
    for (const child of elementChildren(current)) {
      if (localName(child.name) === local) result.push(child)
      visit(child)
    }
  }
  visit(node)
  return result
}

export function firstDescendantNamed(node: XmlElementNode, name: string): XmlElementNode | undefined {
  for (const child of elementChildren(node)) {
    if (child.name === name) return child
    const nested = firstDescendantNamed(child, name)
    if (nested !== undefined) return nested
  }
  return undefined
}

export function firstDescendantByLocalName(node: XmlElementNode, local: string): XmlElementNode | undefined {
  for (const child of elementChildren(node)) {
    if (localName(child.name) === local) return child
    const nested = firstDescendantByLocalName(child, local)
    if (nested !== undefined) return nested
  }
  return undefined
}

/** Concatenate all descendant text nodes. */
export function textContent(node: XmlNode): string {
  if (node.type === 'text') return node.text
  if (node.type === 'comment') return ''
  let out = ''
  for (const child of node.children) out += textContent(child)
  return out
}

export function directText(node: XmlElementNode): string {
  let out = ''
  for (const child of node.children) {
    if (child.type === 'text') out += child.text
  }
  return out
}

/** Deep-clone an XML node. */
export function cloneXmlNode<T extends XmlNode>(node: T): T {
  if (node.type === 'text') return { type: 'text', text: node.text } as T
  if (node.type === 'comment') return { type: 'comment', text: node.text } as T
  return {
    type: 'element',
    name: node.name,
    attrs: { ...node.attrs },
    children: node.children.map(child => cloneXmlNode(child)),
  } as T
}

export function escapeXmlText(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

export function escapeXmlAttr(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/\r/gu, '&#13;')
    .replace(/\n/gu, '&#10;')
    .replace(/\t/gu, '&#9;')
}

/** Serialize a node tree without an XML declaration. */
export function serializeXmlNode(node: XmlNode): string {
  if (node.type === 'text') return escapeXmlText(node.text)
  if (node.type === 'comment') return `<!--${node.text}-->`
  let out = `<${node.name}`
  for (const [key, value] of Object.entries(node.attrs)) {
    out += ` ${key}="${escapeXmlAttr(value)}"`
  }
  if (node.children.length === 0) return `${out}/>`
  out += '>'
  for (const child of node.children) out += serializeXmlNode(child)
  return `${out}</${node.name}>`
}

/** Serialize a complete XML document with the standard OOXML declaration. */
export function serializeXmlDocument(root: XmlElementNode): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${serializeXmlNode(root)}`
}

/** Parse a relationships part. */
export function parseRelationships(xml: string | undefined): Relationship[] {
  const root = parseXmlRoot(xml)
  if (root === undefined) return []
  const relationships: Relationship[] = []
  for (const child of elementChildren(root)) {
    if (localName(child.name) !== 'Relationship') continue
    const id = getAttr(child, 'Id')
    const type = getAttr(child, 'Type')
    const target = getAttr(child, 'Target')
    if (id === undefined || type === undefined || target === undefined) continue
    const targetMode = getAttr(child, 'TargetMode')
    relationships.push({
      id,
      type,
      target,
      ...(targetMode !== undefined ? { targetMode } : {}),
    })
  }
  return relationships
}

export function relationshipById(relationships: readonly Relationship[], id: string): Relationship | undefined {
  return relationships.find(rel => rel.id === id)
}

export function relationshipsByType(relationships: readonly Relationship[], typeSuffix: string): Relationship[] {
  return relationships.filter(rel => rel.type === typeSuffix || rel.type.endsWith(`/${typeSuffix}`))
}

export function relationshipsOfKind(relationships: readonly Relationship[], kind: string): Relationship[] {
  return relationships.filter(rel => rel.type.endsWith(`/${kind}`))
}

/** Resolve an internal OPC relationship target relative to its owner part. */
export function resolvePartPath(ownerPart: string, target: string): string {
  const parts = target.startsWith('/') ? [] : ownerPart.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length > 0) parts.pop()
    } else {
      parts.push(segment)
    }
  }
  return parts.join('/')
}

/** Path to the `.rels` part that belongs to an OPC part. */
export function relsPathForPart(partPath: string): string {
  const slash = partPath.lastIndexOf('/')
  const dir = slash === -1 ? '' : partPath.slice(0, slash + 1)
  const base = slash === -1 ? partPath : partPath.slice(slash + 1)
  return `${dir}_rels/${base}.rels`
}

/** Compute a target path relative to the directory of an owner part. */
export function relativePartTarget(ownerPart: string, targetPath: string): string {
  const ownerDir = ownerPart.split('/').slice(0, -1)
  const targetParts = targetPath.split('/')
  let common = 0
  while (common < ownerDir.length && common < targetParts.length - 1 && ownerDir[common] === targetParts[common]) {
    common += 1
  }
  const up = ownerDir.slice(common).map(() => '..')
  return [...up, ...targetParts.slice(common)].join('/')
}

/**
 * Add or update relationships in a `.rels` XML document. When a relationship of
 * the same Type already exists it is preserved (unless `replaceExisting` is set).
 * Returns the original string unchanged when no edit is required.
 */
export function upsertRelationshipXml(
  relsXml: string | undefined,
  init: RelationshipInit,
  options: { readonly replaceExisting?: boolean } = {},
): { readonly xml: string; readonly id: string; readonly target: string } {
  const root = parseXmlRoot(relsXml)
  if (root === undefined) {
    const created = el('Relationships', { xmlns: PACKAGE_RELATIONSHIPS_NS })
    const id = init.id ?? 'rId1'
    const attrs: Record<string, string> = { Id: id, Type: init.type, Target: init.target }
    if (init.targetMode !== undefined) attrs.TargetMode = init.targetMode
    created.children.push(el('Relationship', attrs))
    return { xml: serializeXmlDocument(created), id, target: init.target }
  }
  const existingNodes = elementChildren(root).filter(child => localName(child.name) === 'Relationship')
  const existingSameType = existingNodes.find(child => getAttr(child, 'Type') === init.type)
  if (existingSameType !== undefined && options.replaceExisting !== true) {
    const id = getAttr(existingSameType, 'Id') ?? init.id ?? 'rId1'
    const target = getAttr(existingSameType, 'Target') ?? init.target
    return { xml: relsXml ?? serializeXmlDocument(root), id, target }
  }
  if (existingSameType !== undefined) {
    const id = getAttr(existingSameType, 'Id') ?? init.id ?? 'rId1'
    existingSameType.attrs.Id = id
    existingSameType.attrs.Type = init.type
    existingSameType.attrs.Target = init.target
    if (init.targetMode !== undefined) existingSameType.attrs.TargetMode = init.targetMode
    return { xml: serializeXmlDocument(root), id, target: init.target }
  }
  const usedIds = new Set(existingNodes.map(child => getAttr(child, 'Id')).filter((value): value is string => value !== undefined))
  let id = init.id
  if (id === undefined || usedIds.has(id)) {
    let next = 1
    while (usedIds.has(`rId${next}`)) next += 1
    id = `rId${next}`
  }
  const attrs: Record<string, string> = { Id: id, Type: init.type, Target: init.target }
  if (init.targetMode !== undefined) attrs.TargetMode = init.targetMode
  root.children.push(el('Relationship', attrs))
  return { xml: serializeXmlDocument(root), id, target: init.target }
}

/** Ensure content types exist, updating the XML only when an Override/Default is missing or different. */
export function updateContentTypesXml(
  xml: string | undefined,
  overrides: readonly ContentTypeOverride[],
  defaults: readonly { readonly extension: string; readonly contentType: string }[] = [],
): string {
  let root = parseXmlRoot(xml)
  if (root === undefined) {
    root = el('Types', { xmlns: CONTENT_TYPES_NS })
  }
  let changed = parseXmlRoot(xml) === undefined
  for (const def of defaults) {
    const extension = def.extension.toLowerCase()
    const existing = elementChildren(root).find(
      child => localName(child.name) === 'Default' && (getAttr(child, 'Extension') ?? '').toLowerCase() === extension,
    )
    if (existing === undefined) {
      root.children.push(el('Default', { Extension: def.extension, ContentType: def.contentType }))
      changed = true
    } else if (getAttr(existing, 'ContentType') !== def.contentType) {
      existing.attrs.ContentType = def.contentType
      changed = true
    }
  }
  for (const override of overrides) {
    const partName = override.partName.startsWith('/') ? override.partName : `/${override.partName}`
    const key = partName.toLowerCase()
    const existing = elementChildren(root).find(
      child => localName(child.name) === 'Override' && (getAttr(child, 'PartName') ?? '').toLowerCase() === key,
    )
    if (existing === undefined) {
      root.children.push(el('Override', { PartName: partName, ContentType: override.contentType }))
      changed = true
    } else if (getAttr(existing, 'ContentType') !== override.contentType) {
      existing.attrs.ContentType = override.contentType
      changed = true
    }
  }
  if (!changed && xml !== undefined) return xml
  return serializeXmlDocument(root)
}

export function decodeXmlBytes(bytes: Uint8Array): string {
  if (
    (bytes[0] === 0xff && bytes[1] === 0xfe)
    || (bytes[0] === 0x3c && bytes[1] === 0)
  ) {
    return new TextDecoder('utf-16le').decode(bytes)
  }
  if (
    (bytes[0] === 0xfe && bytes[1] === 0xff)
    || (bytes[0] === 0 && bytes[1] === 0x3c)
  ) {
    return new TextDecoder('utf-16be').decode(bytes)
  }
  return strFromU8(bytes)
}

export function encodeXmlText(text: string): Uint8Array {
  return strToU8(text)
}

export function unzipArchive(bytes: Uint8Array): Record<string, Uint8Array> {
  const raw = unzipSync(bytes)
  const entries: Record<string, Uint8Array> = {}
  for (const [path, data] of Object.entries(raw)) entries[path] = data
  return entries
}

export function zipArchive(entries: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  for (const [path, data] of Object.entries(entries)) files[path] = data
  return zipSync(files, { level: 6 })
}

export function cloneArchive(archive: Readonly<Record<string, Uint8Array>>): Record<string, Uint8Array> {
  return { ...archive }
}

/** Case-tolerant archive lookup (OPC names are ASCII case-insensitive). */
export function getArchiveEntry(
  archive: Readonly<Record<string, Uint8Array>>,
  path: string,
): Uint8Array | undefined {
  const direct = archive[path]
  if (direct !== undefined) return direct
  const wanted = path.replace(/^\/+/u, '').toLowerCase()
  for (const [key, value] of Object.entries(archive)) {
    if (key.replace(/^\/+/u, '').toLowerCase() === wanted) return value
  }
  return undefined
}

export function getArchiveXml(
  archive: Readonly<Record<string, Uint8Array>>,
  path: string,
): string | undefined {
  const bytes = getArchiveEntry(archive, path)
  return bytes === undefined ? undefined : decodeXmlBytes(bytes)
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const end = Math.min(start + chunkSize, bytes.length)
    let chunk = ''
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i] ?? 0
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0)
      chunk += BASE64_ALPHABET[(triplet >> 18) & 63]
      chunk += BASE64_ALPHABET[(triplet >> 12) & 63]
      chunk += b1 === undefined ? '=' : BASE64_ALPHABET[(triplet >> 6) & 63]
      chunk += b2 === undefined ? '=' : BASE64_ALPHABET[triplet & 63]
    }
    chunks.push(chunk)
  }
  return chunks.join('')
}

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/gu, '')
  const output: number[] = []
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i] ?? '')
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1] ?? '')
    const c2Char = clean[i + 2]
    const c3Char = clean[i + 3]
    const c2 = c2Char === undefined || c2Char === '=' ? -1 : BASE64_ALPHABET.indexOf(c2Char)
    const c3 = c3Char === undefined || c3Char === '=' ? -1 : BASE64_ALPHABET.indexOf(c3Char)
    if (c0 < 0 || c1 < 0) break
    output.push((c0 << 2) | (c1 >> 4))
    if (c2 >= 0) output.push(((c1 & 15) << 4) | (c2 >> 2))
    if (c2 >= 0 && c3 >= 0) output.push(((c2 & 3) << 6) | c3)
  }
  return new Uint8Array(output)
}

export function mimeTypeForPath(path: string): string {
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  switch (extension) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'gif': return 'image/gif'
    case 'webp': return 'image/webp'
    case 'svg': return 'image/svg+xml'
    case 'bmp': return 'image/bmp'
    case 'tif':
    case 'tiff': return 'image/tiff'
    case 'emf': return 'image/x-emf'
    case 'wmf': return 'image/x-wmf'
    case 'xml': return 'application/xml'
    case 'rels': return RELS_CONTENT_TYPE
    default: return 'application/octet-stream'
  }
}

export function bytesToDataUrl(bytes: Uint8Array, path: string): string {
  return `data:${mimeTypeForPath(path)};base64,${bytesToBase64(bytes)}`
}

export function dataUrlToBytes(dataUrl: string): { readonly mimeType: string; readonly bytes: Uint8Array } | undefined {
  const match = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]*)$/u.exec(dataUrl)
  if (match === null) return undefined
  return { mimeType: match[1] ?? '', bytes: base64ToBytes(match[2] ?? '') }
}

/** Normalize an OOXML hex color into `#RRGGBB`. */
export function normalizeHexColor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim().replace(/^#/u, '')
  if (/^[0-9a-fA-F]{6}$/u.test(trimmed)) return `#${trimmed.toUpperCase()}`
  if (/^[0-9a-fA-F]{8}$/u.test(trimmed)) return `#${trimmed.slice(2).toUpperCase()}`
  return undefined
}

export function stripHashColor(value: string): string {
  const trimmed = value.trim().replace(/^#/u, '')
  return /^[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed.toUpperCase() : trimmed
}

export function parseBooleanAttribute(value: string | undefined, defaultValue = true): boolean {
  if (value === undefined) return defaultValue
  const normalized = value.trim().toLowerCase()
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') return false
  return true
}

export function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function roundNumber(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function truncateQuote(text: string, maxLength = 80): string {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`
}

/** Ensure namespace declarations exist on an element start tag string. */
export function ensureNamespacesInStartTag(
  startTag: string,
  namespaces: readonly { readonly prefix: string; readonly uri: string }[],
): string {
  let result = startTag
  for (const { prefix, uri } of namespaces) {
    const pattern = new RegExp(`\\sxmlns:${prefix}\\s*=`, 'u')
    if (!pattern.test(result)) {
      result = result.replace(/\s*(\/?>)$/u, ` xmlns:${prefix}="${escapeXmlAttr(uri)}"$1`)
    }
  }
  return result
}

/** Extract the opening tag of the root element from an original XML string. */
export function extractRootStartTag(xml: string): string | undefined {
  const withoutProlog = xml.replace(/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/u, '')
  const match = /^<([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)(?:\s[^>]*)?>/u.exec(withoutProlog)
  return match === null ? undefined : match[0]
}
