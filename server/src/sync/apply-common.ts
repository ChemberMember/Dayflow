// What the merge code of engine.ts and planner.ts shares.
import type { Auth } from '../context'
import type { Tx } from '../db'
import type { WorkspaceRole } from '../shared'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class Reject extends Error {
  constructor(public readonly reason: string) {
    super(reason)
  }
}

/** Side effects collected while applying a batch; processed once before commit. */
export interface Effects {
  /** users whose devices must pull */
  notifyUsers: Set<string>
  /** cards whose projection must be rebuilt */
  cards: Set<string>
  /** projects whose projection must be rebuilt entirely */
  projects: Set<string>
  /** (project, user) pairs to rebuild */
  projectUsers: Map<string, Set<string>>
  /** workspaces whose members must pull (project / project_member changes) */
  workspaces: Set<string>
  /** projects whose team feed changed (SSE `feed` event to workspace members) */
  feedProjects: Set<string>
}

export const newEffects = (): Effects => ({
  notifyUsers: new Set(),
  cards: new Set(),
  projects: new Set(),
  projectUsers: new Map(),
  workspaces: new Set(),
  feedProjects: new Set(),
})

export interface ApplyCtx {
  tx: Tx
  auth: Auth
  now: number
  fx: Effects
  roles: Map<string, WorkspaceRole | null>
  /** the writer is a phone or a browser, not a PC; looked up on first use when not set */
  phone?: boolean
}

export function parseData<T>(schema: { safeParse(v: unknown): { success: boolean; data?: T } }, data: unknown): T {
  const r = schema.safeParse(data ?? {})
  if (!r.success) throw new Reject('invalid_data')
  return r.data as T
}

export function checkUserField(c: ApplyCtx, data: Record<string, unknown> | undefined) {
  if (data && data.userId !== undefined && data.userId !== c.auth.userId) throw new Reject('user_mismatch')
}
