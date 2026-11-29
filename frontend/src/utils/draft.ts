import type { Range, Version } from '@/api/contracts'
import { normalizeCuts } from './cuts'

export type Draft = {
  projectId: string
  duration: number
  baseVersionId: string | null
  saved: Range[]
  cuts: Range[]
  past: Range[][]
  future: Range[][]
  revision: number
}
export type DraftAction =
  | { type: 'edit'; cuts: Range[] }
  | { type: 'undo' } | { type: 'redo' }
  | { type: 'open'; projectId: string; duration: number; version: Version | null }
  | { type: 'refetch'; projectId: string; duration: number; version: Version | null }
  | { type: 'saved'; version: Version; submittedRevision: number }

export const sameCuts = (a: readonly Range[], b: readonly Range[]) =>
  a.length === b.length && a.every((r, i) => r.start_ms === b[i].start_ms && r.end_ms === b[i].end_ms)
export const isDirty = (draft: Draft) => !sameCuts(draft.cuts, draft.saved)
export function createDraft(projectId: string, duration: number, version: Version | null): Draft {
  const cuts = normalizeCuts(version?.removals ?? [], duration)
  return { projectId, duration, baseVersionId: version?.id ?? null, saved: cuts, cuts, past: [], future: [], revision: 0 }
}
export function draftReducer(state: Draft, action: DraftAction): Draft {
  switch (action.type) {
    case 'open':
      return createDraft(action.projectId, action.duration, action.version)
    case 'refetch':
      // Network refresh must never replace an editor's selected version or local decisions.
      return state.projectId === action.projectId ? state : createDraft(action.projectId, action.duration, action.version)
    case 'edit': {
      const cuts = normalizeCuts(action.cuts, state.duration)
      return sameCuts(cuts, state.cuts) ? state : {
        ...state, cuts, past: [...state.past, state.cuts], future: [], revision: state.revision + 1,
      }
    }
    case 'undo': {
      const cuts = state.past.at(-1)
      return cuts ? { ...state, cuts, past: state.past.slice(0, -1), future: [state.cuts, ...state.future], revision: state.revision + 1 } : state
    }
    case 'redo': {
      const cuts = state.future[0]
      return cuts ? { ...state, cuts, past: [...state.past, state.cuts], future: state.future.slice(1), revision: state.revision + 1 } : state
    }
    case 'saved':
      return {
        ...state, baseVersionId: action.version.id, saved: action.version.removals,
        ...(state.revision === action.submittedRevision ? { cuts: action.version.removals, past: [], future: [] } : {}),
      }
  }
}
