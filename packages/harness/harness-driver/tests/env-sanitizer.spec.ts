/** Antigravity ACP environment sanitizer: Crashpad and credential scrubbing. */
import { describe, expect, it } from 'vitest'
import { scrubAntigravityAcpEnvironment } from '../src/adapters/env-sanitizer.ts'

describe('scrubAntigravityAcpEnvironment', () => {
  it('removes Electron and Chromium Crashpad pipe variables', () => {
    const env: Record<string, string | undefined> = {
      ELECTRON_CRASHPAD_PIPE_NAME: 'electron-pipe',
      CHROME_CRASHPAD_PIPE_NAME: 'chrome-pipe',
      CRASHPAD_HANDLER_PID: '42',
      PATH: '/bin',
    }
    const removed = scrubAntigravityAcpEnvironment(env, {}, { platform: 'linux' })
    expect(env).toEqual({ PATH: '/bin' })
    expect(removed).toEqual(expect.arrayContaining([
      'ELECTRON_CRASHPAD_PIPE_NAME',
      'CHROME_CRASHPAD_PIPE_NAME',
      'CRASHPAD_HANDLER_PID',
    ]))
  })

  it('matches Crashpad and credential names case-insensitively on Windows', () => {
    const env: Record<string, string | undefined> = {
      electron_crashpad_pipe_name: 'pipe',
      gemini_api_key: 'key',
      google_cloud_project: 'proj',
      agy_acp_storage: 'file',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      PATH: 'C:\\bin',
    }
    const removed = scrubAntigravityAcpEnvironment(env, {}, { platform: 'win32' })
    expect(env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PATH: 'C:\\bin' })
    expect(removed).toHaveLength(4)
  })

  it('strips explicit and inherited Google/agy ACP variables while keeping auto-update and PATH', () => {
    const env: Record<string, string | undefined> = {
      GEMINI_API_KEY: 'explicit',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      PATH: '/bin',
    }
    const inherited: NodeJS.ProcessEnv = {
      GCLOUD_PROJECT: 'project',
      CLOUDSDK_CORE_PROJECT: 'core-project',
      GOOGLE_APPLICATION_CREDENTIALS: '/adc.json',
      GOOGLE_CLOUD_PROJECT: 'cloud-project',
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      HOME: '/home/user',
    }
    const removed = scrubAntigravityAcpEnvironment(env, inherited, { platform: 'linux' })
    expect(env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true', PATH: '/bin' })
    expect(removed).toEqual(expect.arrayContaining([
      'GEMINI_API_KEY',
      'GCLOUD_PROJECT',
      'CLOUDSDK_CORE_PROJECT',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'AGY_ACP_FORCE_FILE_STORAGE',
    ]))
    expect(removed).not.toContain('HOME')
    expect(removed).not.toContain('AGY_CLI_DISABLE_AUTO_UPDATE')
  })

  it('keeps explicitly authorized credentials and still removes Crashpad variables', () => {
    const env: Record<string, string | undefined> = {
      GEMINI_API_KEY: 'key',
      GOOGLE_CLOUD_PROJECT: 'project',
      ELECTRON_CRASHPAD_PIPE_NAME: 'pipe',
      PATH: '/bin',
    }
    const removed = scrubAntigravityAcpEnvironment(env, {}, {
      platform: 'linux',
      keep: ['GEMINI_API_KEY'],
    })
    expect(env).toEqual({ GEMINI_API_KEY: 'key', PATH: '/bin' })
    expect(removed).toEqual(expect.arrayContaining(['GOOGLE_CLOUD_PROJECT', 'ELECTRON_CRASHPAD_PIPE_NAME']))
  })

  it('keeps lowercase credential names untouched on POSIX', () => {
    const env: Record<string, string | undefined> = { gemini_api_key: 'lowercase', PATH: '/bin' }
    const removed = scrubAntigravityAcpEnvironment(env, {}, { platform: 'linux' })
    expect(env).toEqual({ gemini_api_key: 'lowercase', PATH: '/bin' })
    expect(removed).toEqual([])
  })

  it('keeps the credentials of an explicitly selected saved account method', () => {
    const env: Record<string, string | undefined> = {
      GEMINI_API_KEY: 'key',
      GOOGLE_GEMINI_BASE_URL: 'https://example.invalid',
      GOOGLE_CLOUD_PROJECT: 'project',
      PATH: '/bin',
    }
    scrubAntigravityAcpEnvironment(env, {}, { platform: 'linux', method: 'gemini-api-key' })
    expect(env).toEqual({
      GEMINI_API_KEY: 'key',
      GOOGLE_GEMINI_BASE_URL: 'https://example.invalid',
      PATH: '/bin',
    })
  })
})
