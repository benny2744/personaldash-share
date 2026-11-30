// Separate from transcript loading: cached history may render before the
// owning switch has bound the session and restored its draft.
export function sessionReadinessReducer(owner, action) {
  switch (action.type) {
    case 'begin':
      return action.generation;
    case 'finish':
      return owner === action.generation ? null : owner;
    case 'reset':
      return null;
    default:
      return owner;
  }
}
