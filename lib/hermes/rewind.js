// Editing and regenerating replace Hermes history from one of your messages on.
// These helpers decide which messages offer that, and apply an accepted rewind.

// How Hermes and this app have stored a message that carried an image. Sending
// such a row again as text would drop the picture.
const IMAGE_TEXT = /\[screenshot( detail=\w+)?\]|\[image\]|\[Image attached( at)?: |@image:|\[The user (sent|attached) an image|^\(attached image\)$/i;

// Refusals Hermes returns before it changes anything.
const REFUSALS = new Set([4001, 4002, 4004, 4009, 4010, 4018, 4028, 4029, 4030, 4033, 4122, 5035, -32601, -32602]);

export const isRowId = id => Number.isSafeInteger(id) && id > 0;
export const isRewindRefusal = error => REFUSALS.has(error?.code);

export function hasImageContent(content) {
  if (Array.isArray(content)) return content.some(part => String(part?.type || '').includes('image'));
  return IMAGE_TEXT.test(String(content || ''));
}

/**
 * @returns {{ edit: Map<string|number, object>, regenerate: object|null }}
 * `edit` is keyed by your message ID. `regenerate` is for the latest answer and
 * carries that answer's ID as `answerId`.
 */
export function rewindActions(messages = []) {
  const edit = new Map();
  let regenerate = null;
  // Rows Hermes wrote itself are not exchanges of yours.
  const users = messages.filter(row => row.role === 'user' && !row.displayKind);
  users.forEach((row, index) => {
    const replay = row.replayText ?? row.content;
    if (!isRowId(row.row_id) || row.hasImage || row.uncertainSubmission || row.recoveryPending ||
        row.attachments?.some(file => String(file?.type || '').startsWith('image/')) ||
        typeof replay !== 'string' || !replay.trim()) return;
    const target = { messageId: row.id, rowId: row.row_id, replay, later: users.length - 1 - index, first: index === 0 };
    // The editor must show what would be sent. A skill command or a message
    // with attached files was sent as something else until the chat is reopened.
    if (replay === row.content) edit.set(row.id, target);
    if (index !== users.length - 1) return;
    const answer = messages.slice(messages.indexOf(row) + 1)
      .findLast(item => item.role === 'assistant' && item.content && !item.streaming);
    if (answer) regenerate = { ...target, answerId: answer.id };
  });
  return { edit, regenerate };
}

/**
 * Whether Hermes holds messages after the target that this screen has not shown.
 * "After" is the place in the history: row IDs need not increase across
 * compression.
 */
export function hasUnseenTurns(serverRows, messages, rowId) {
  const at = Array.isArray(serverRows) ? serverRows.findIndex(row => row.id === rowId) : -1;
  if (at < 0) return true;
  const seen = new Set(messages.filter(row => row.role === 'user').map(row => row.row_id));
  return serverRows.slice(at + 1).some(row => row.role === 'user' && !row.display_kind && !seen.has(row.id));
}

/**
 * Remove the replaced rows and add your new message. Rows of the new turn may
 * already have arrived; anything in neither list belongs to it.
 */
export function commitRewind(state, { removeIds, keepIds, survivors, turnId, id, text, rowId }) {
  const removed = new Set(removeIds);
  const known = new Set([...removeIds, ...keepIds]);
  const keptTurns = new Set(state.messages.filter(row => !removed.has(row.id)).map(row => row.turn_id));
  const droppedTurns = new Set(state.messages.filter(row => removed.has(row.id) && row.turn_id && !keptTurns.has(row.turn_id))
    .map(row => row.turn_id));
  const messages = state.messages.filter(row => !removed.has(row.id)).map(row =>
    // Hermes can rewrite the rows it keeps. An ID it did not confirm is dropped.
    survivors && row.role === 'user' && row.row_id && !survivors.includes(row.row_id) ? { ...row, row_id: undefined } : row);
  const arrived = messages.findIndex(row => !known.has(row.id));
  const started = arrived >= 0 || (state.running && Boolean(state.activeTurnId) && !droppedTurns.has(state.activeTurnId));
  const turn = arrived >= 0 ? messages[arrived].turn_id : started ? state.activeTurnId : turnId;
  messages.splice(arrived >= 0 ? arrived : messages.length, 0, {
    id, role: 'user', content: text, row_id: isRowId(rowId) ? rowId : undefined, streaming: false,
    interrupted: false, provisional: true, local: true, turn_id: turn, timestamp: new Date().toISOString(), attachments: [],
  });
  return {
    ...state,
    messages,
    tools: state.tools.filter(tool => !droppedTurns.has(tool.turn_id)),
    delegations: state.delegations.filter(child => !droppedTurns.has(child.turn_id)),
    error: null,
    interrupted: false,
    ...(started ? {} : { running: true, activeTurnId: turn }),
  };
}

/**
 * Before reloading from Hermes, stop treating on-screen rows as unsaved live
 * output, so the reload replaces them and does not set them aside as recovered.
 */
export function settleHistory(state) {
  return {
    ...state,
    messages: state.messages.map(({ provisional, uncertainSubmission, recoveryPending, local, ...row }) =>
      ({ ...row, streaming: false })),
    tools: [],
  };
}
