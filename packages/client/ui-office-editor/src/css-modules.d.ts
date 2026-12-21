declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

declare module '*.css'

/** FortuneSheet's stylesheet is scoped by the Excel editor component. */
declare module '@fortune-sheet/react/dist/index.css?inline' {
  const source: string
  export default source
}
