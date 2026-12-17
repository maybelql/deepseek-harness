import { defineConfig } from 'tsdown'
import { decoratorPlugin } from '../../typert/generator/lib/types/tsdown-plugin.js'

const entry = (path: string, withDecorator = false) => ({
  entry: [path],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  fixedExtension: false,
  dts: false,
  clean: false,
  ...withDecorator ? { plugins: [decoratorPlugin()] } : {},
})

/** Build self-contained Loader entries for both the registry service and its built-in probes. */
export default defineConfig([
  entry('lib/types/index.js', true),
  entry('lib/types/probes.js'),
])
