/**
 * Settings card controller for the `latex-kit` plugin configuration namespace.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel,
  settingsNumberField,
  settingsTextField,
  type SettingsFieldState,
  type SettingsFormActions,
  type SettingsFormScope,
  type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Profile entry id of the host LaTeX service in `cordis.patch.yml`. */
export const LATEX_KIT_NS = 'latex-kit'

/** Editable subset of `latex-kit` settings. */
export interface LatexSettings {
  texBinDir?: string
  compiler?: string
  projectDir?: string
  mainFile?: string
  outputDir?: string
  timeoutMs?: number
}

/** Snapshot rendered by `LatexSettingsCard`. */
export interface LatexSettingsCardState extends SettingsFormShell {
  texBinDir: SettingsFieldState
  compiler: SettingsFieldState
  projectDir: SettingsFieldState
  mainFile: SettingsFieldState
  outputDir: SettingsFieldState
  timeoutMs: SettingsFieldState
}

/** Slot-injected face for `LatexSettingsCard`. */
export interface LatexSettingsCardFace extends SettingsFormActions {
  hooks: {
    latexSettings: SnapshotStore<LatexSettingsCardState>
  }
}

/** Bridges `configForms.get('latex-kit')` onto a staged Settings form. */
export class LatexSettingsCardController {
  private readonly form: SettingsFormModel<LatexSettings>
  private readonly store: SnapshotStore<LatexSettingsCardState>

  constructor(scope: SettingsFormScope<LatexSettings>) {
    this.form = new SettingsFormModel(scope, [
      settingsTextField('texBinDir'),
      settingsTextField('compiler'),
      settingsTextField('projectDir'),
      settingsTextField('mainFile'),
      settingsTextField('outputDir'),
      settingsNumberField('timeoutMs'),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): LatexSettingsCardState {
    return {
      ...this.form.shell(),
      texBinDir: this.form.field('texBinDir'),
      compiler: this.form.field('compiler'),
      projectDir: this.form.field('projectDir'),
      mainFile: this.form.field('mainFile'),
      outputDir: this.form.field('outputDir'),
      timeoutMs: this.form.field('timeoutMs'),
    }
  }

  /** Build the face injected into `LatexSettingsCard`. */
  inject(): LatexSettingsCardFace {
    return { hooks: { latexSettings: this.store }, ...this.form.actions() }
  }

  /** Release form subscriptions. */
  dispose(): void {
    this.form.dispose()
  }
}
