import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

const require = createRequire(import.meta.url)

/** FortuneSheet omits its repository license from the npm payload. */
function bundledLicenseBanner(): string {
  const fortune = readFileSync(join(import.meta.dirname, 'licenses/FortuneSheet.txt'), 'utf8')
  const excel = readFileSync(join(dirname(require.resolve('exceljs/package.json')), 'LICENSE'), 'utf8')
  const xml = readFileSync(join(dirname(dirname(require.resolve('fast-xml-parser'))), 'LICENSE'), 'utf8')
  const zip = readFileSync(join(dirname(require.resolve('fflate/package.json')), 'LICENSE'), 'utf8')
  return ['//! Bundled spreadsheet license notices', ...[fortune, excel, xml, zip].join('\n').trimEnd().split('\n').map(line => `// ${line}`)]
    .join('\n')
}

const bundle = clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  clientBanner: fileName => fileName.endsWith('client.js') ? bundledLicenseBanner() : undefined,
})

/** Resolve browser entry points for bundled spreadsheet and OOXML libraries. */
export default (options: Parameters<typeof bundle>[0]): UserConfig[] => bundle(options).map(config =>
  config.name?.endsWith('/client') === true
    ? {
      ...config,
      platform: 'browser',
      alias: {
        ...config.alias,
        fflate: require.resolve('fflate/browser'),
      },
      inputOptions: {
        ...config.inputOptions,
        resolve: {
          ...config.inputOptions?.resolve,
          mainFields: ['browser', 'module', 'main'],
          aliasFields: [['browser']],
          conditionNames: ['browser', 'import', 'module', 'default'],
        },
      },
    }
    : config,
)
