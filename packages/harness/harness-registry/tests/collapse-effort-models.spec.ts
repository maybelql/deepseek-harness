import { describe, expect, it } from 'vitest'
import { collapseEffortVariantModels } from '../src/probes/shared.ts'

describe('collapseEffortVariantModels', () => {
  it('collapses effort-suffixed models into one base model with sorted effortLevels and effortModelIds', () => {
    const raw = [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)' },
      { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)' },
      { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)' },
      { id: 'gemini-4-neon-low', displayName: 'Gemini Neon (Low)' },
      { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)' },
      { id: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)' },
      { id: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)' },
      { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
    ]
    const collapsed = collapseEffortVariantModels(raw)
    expect(collapsed).toEqual([
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini Neon',
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        effortModelIds: {
          high: 'gemini-4-neon-high',
          xhigh: 'gemini-4-neon-xhigh',
          medium: 'gemini-4-neon-medium',
          low: 'gemini-4-neon-low',
        },
      },
      { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      { id: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)' },
      {
        id: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        effortLevels: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        effortModelIds: {
          low: 'claude-opus-5-5-low',
          medium: 'claude-opus-5-5-medium',
          high: 'claude-opus-5-5-high',
        },
      },
    ])
  })

  it('leaves singletons and models already carrying effortLevels untouched', () => {
    const raw = [
      { id: 'solo-high', displayName: 'Solo Model (High)' },
      { id: 'codex-1', displayName: 'Codex 1', effortLevels: ['low', 'high'] },
    ]
    expect(collapseEffortVariantModels(raw)).toEqual(raw)
  })
})
