// Single import point for the contract shared with the desktop client and the dashboard.
// The file lives in the desktop app; esbuild bundles it into dist/index.js.
export * from '../../windows/src/shared/sync-types'
export { PLANNER_COLORS } from '../../windows/src/shared/planner-types'
export {
  clampStart,
  dayBefore,
  normalizeIcon,
  occurrenceId,
  occurrencesBetween,
  repeatMatches,
  suggestionTaskId,
  uuidV5,
  verdictSig,
} from '../../windows/src/shared/planner-logic'
