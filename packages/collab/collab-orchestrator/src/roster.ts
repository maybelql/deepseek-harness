/**
 * Mode A (Lead + specialist fleet) roster presets and DAG readiness: maps
 * pending tasks whose dependencies are all completed to the harness that owns
 * their assigned task or matching roster role.
 */

import type { HarnessId } from '@deepseek-ai/dsh-harness-registry'
import type {
  PickedRosterTask,
  RosterRoleAssignment,
  RosterTaskInput,
  TeamRosterPreset,
} from './types.ts'

function harnessId(value: string): HarnessId {
  return value as HarnessId
}

/** Built-in team roster presets in display order. */
export const ROSTER_PRESETS: readonly TeamRosterPreset[] = [
  {
    id: 'all-star',
    name: 'All-Star',
    description: 'Lead Antigravity, backend Codex, frontend and test Claude, summary DSH',
    roles: [
      { role: 'lead', harness: harnessId('antigravity') },
      { role: 'backend', harness: harnessId('codex') },
      { role: 'frontend', harness: harnessId('claude') },
      { role: 'test', harness: harnessId('claude') },
      { role: 'summary', harness: harnessId('dsh') },
    ],
  },
  {
    id: 'dual-code',
    name: 'Dual Code',
    description: 'Lead Claude, worker Codex',
    roles: [
      { role: 'lead', harness: harnessId('claude') },
      { role: 'worker', harness: harnessId('codex') },
    ],
  },
  {
    id: 'dsh-native',
    name: 'DSH Native',
    description: 'Every role runs on the DSH native harness',
    roles: [
      { role: 'lead', harness: harnessId('dsh') },
      { role: 'worker', harness: harnessId('dsh') },
      { role: 'reviewer', harness: harnessId('dsh') },
    ],
  },
]

/** Key phrases that identify each roster role in task text. */
const ROLE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  lead: ['lead', 'plan', 'contract', 'architect', 'design', 'coordinate', '主控', '规划', '契约', '架构', '设计'],
  backend: ['backend', 'server', 'api', 'database', 'logic', 'service', 'endpoint', '后端', '服务端', '接口', '逻辑'],
  frontend: ['frontend', 'ui', 'client', 'component', 'page', 'view', 'react', 'css', '前端', '组件', '界面'],
  test: ['test', 'spec', 'qa', 'coverage', 'unit', 'e2e', '测试', '单测', '验收'],
  summary: ['summary', 'doc', 'readme', 'document', 'report', '总结', '文档', '说明'],
  reviewer: ['review', 'audit', 'check', '审查', '复核', '检查'],
  worker: ['worker', 'implement', 'feature', 'code', '实现', '开发', '编码'],
}

/** Look up one built-in preset by id. */
export function getRosterPreset(id: string): TeamRosterPreset | undefined {
  return ROSTER_PRESETS.find(preset => preset.id === id)
}

/** List all built-in roster presets as a fresh array. */
export function listRosterPresets(): TeamRosterPreset[] {
  return [...ROSTER_PRESETS]
}

type RosterInput =
  | TeamRosterPreset
  | string
  | readonly RosterRoleAssignment[]
  | ReadonlyMap<string, HarnessId>
  | Readonly<Record<string, HarnessId>>

function normalizeRole(value: string): string {
  return value.trim().toLowerCase()
}

function isRoleList(value: RosterInput): value is readonly RosterRoleAssignment[] {
  return Array.isArray(value)
}

function isRoleMap(value: RosterInput): value is ReadonlyMap<string, HarnessId> {
  return value instanceof Map
}

function isRosterPreset(value: RosterInput): value is TeamRosterPreset {
  return typeof value === 'object' && !Array.isArray(value)
    && 'roles' in value && Array.isArray(value.roles)
}

function resolveRosterRoles(roster: RosterInput): readonly RosterRoleAssignment[] {
  if (typeof roster === 'string') {
    const preset = getRosterPreset(roster)
    if (preset === undefined) throw new Error(`unknown roster preset: ${roster}`)
    return preset.roles
  }
  if (isRoleList(roster)) return roster
  if (isRoleMap(roster)) {
    return [...roster.entries()].map(([role, harness]) => ({ role, harness }))
  }
  if (isRosterPreset(roster)) return roster.roles
  return Object.entries(roster).map(([role, harness]) => ({ role, harness }))
}

function assignmentHarness(assignment: RosterRoleAssignment): HarnessId | undefined {
  return assignment.harness ?? assignment.harnessId
}

function findAssignmentByRole(
  roles: readonly RosterRoleAssignment[],
  role: string,
): RosterRoleAssignment | undefined {
  const wanted = normalizeRole(role)
  if (wanted.length === 0) return undefined
  const exact = roles.find(assignment => normalizeRole(assignment.role) === wanted)
  if (exact !== undefined) return exact
  return roles.find(assignment => normalizeRole(assignment.role).includes(wanted))
    ?? roles.find(assignment => wanted.includes(normalizeRole(assignment.role)))
}

function scoreRoleText(roles: readonly RosterRoleAssignment[], text: string): RosterRoleAssignment | undefined {
  const lowered = text.toLowerCase()
  let best: RosterRoleAssignment | undefined
  let bestScore = 0
  for (const assignment of roles) {
    const role = normalizeRole(assignment.role)
    let score = 0
    if (role.length > 0 && lowered.includes(role)) score += 3
    for (const keyword of ROLE_KEYWORDS[role] ?? []) {
      if (lowered.includes(keyword.toLowerCase())) score += 1
    }
    if (score > bestScore) {
      best = assignment
      bestScore = score
    }
  }
  return best
}

function taskText(task: RosterTaskInput): string {
  return [task.id, task.subject, task.description, task.role, task.assignedRole]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
}

function resolveTaskRole(task: RosterTaskInput, roles: readonly RosterRoleAssignment[]): string | undefined {
  const explicitRole = task.role ?? task.assignedRole
  if (explicitRole !== undefined) {
    const matched = findAssignmentByRole(roles, explicitRole)
    if (matched !== undefined) return matched.role
  }
  const inferred = scoreRoleText(roles, taskText(task))
  if (inferred !== undefined) return inferred.role
  const fallback = roles.find(assignment => normalizeRole(assignment.role) === 'lead') ?? roles[0]
  return fallback?.role
}

function resolveTaskHarness(
  task: RosterTaskInput,
  roles: readonly RosterRoleAssignment[],
  role: string | undefined,
): HarnessId | undefined {
  if (typeof task.assignedHarness === 'string' && task.assignedHarness.length > 0) {
    return harnessId(task.assignedHarness)
  }
  if (role !== undefined) {
    const matched = roles.find(assignment => normalizeRole(assignment.role) === normalizeRole(role))
    const harness = matched === undefined ? undefined : assignmentHarness(matched)
    if (harness !== undefined) return harness
  }
  const fallback = roles.find(assignment => normalizeRole(assignment.role) === 'lead') ?? roles[0]
  return fallback === undefined ? undefined : assignmentHarness(fallback)
}

/**
 * Select pending tasks whose `blockedBy` dependencies are all completed and
 * enrich each with the harness resolved from its `assignedHarness` or matching
 * roster role.
 * @param tasks - task snapshots (for example TeamTaskSnapshot values) in board order.
 * @param roster - a preset, preset id, role list, or role-to-harness map.
 * @returns ready tasks with `harness`/`harnessId`/`assignedHarness` populated.
 */
export function pickReadyTasks<T extends RosterTaskInput>(
  tasks: readonly T[],
  roster: RosterInput,
): PickedRosterTask<T>[] {
  const roles = resolveRosterRoles(roster)
  if (roles.length === 0) throw new Error('roster must define at least one role assignment')
  const byId = new Map<string, RosterTaskInput>()
  for (const task of tasks) byId.set(task.id, task)
  const ready: PickedRosterTask<T>[] = []
  for (const task of tasks) {
    if (task.status !== 'pending') continue
    const dependencies = task.blockedBy ?? []
    const blocked = dependencies.some((dependency) => {
      const dependencyTask = byId.get(dependency)
      return dependencyTask === undefined || dependencyTask.status !== 'completed'
    })
    if (blocked) continue
    const resolvedRole = resolveTaskRole(task, roles)
    const harness = resolveTaskHarness(task, roles, resolvedRole)
    if (harness === undefined) continue
    ready.push({
      ...task,
      harness,
      harnessId: harness,
      assignedHarness: harness,
      ...(resolvedRole === undefined ? {} : { resolvedRole }),
    })
  }
  return ready
}
