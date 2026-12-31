/**
 * Persist chat workspace panel visibility/widths in localStorage.
 */

const STORAGE_KEY = 'workdash.hermes.chat.panels';

// Composer sizing (Hermes + DingTalk): null = auto-grow with content up to a
// CSS cap; a number = manual height set by dragging the composer grip. The
// clamps live here so normalizePanelState and the grip drag agree.
export const COMPOSER_MIN_HEIGHT = 84;
export const COMPOSER_MAX_HEIGHT = 560;

export const DEFAULT_PANEL_STATE = {
  sessionsOpen: true,
  sessionsWidth: 280,
  workspaceOpen: true,
  workspaceWidth: 300,
  workspaceTab: 'files',
  // Session statistics section pinned to the bottom of the workspace panel.
  statsOpen: true,
  // Composers default to auto-grow (null); a drag stores a manual height.
  composerHeight: null,
  dingtalkComposerHeight: null,
  chatMode: 'hermes',
  // Selected Hermes profile ('' = launch default). Runtime selection, not chat state.
  hermesProfile: '',
};

/**
 * @param {unknown} raw
 */
export function normalizePanelState(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    sessionsOpen:
      typeof value.sessionsOpen === 'boolean'
        ? value.sessionsOpen
        : DEFAULT_PANEL_STATE.sessionsOpen,
    sessionsWidth: clamp(
      Number(value.sessionsWidth) || DEFAULT_PANEL_STATE.sessionsWidth,
      200,
      420,
    ),
    workspaceOpen:
      typeof value.workspaceOpen === 'boolean'
        ? value.workspaceOpen
        : DEFAULT_PANEL_STATE.workspaceOpen,
    workspaceWidth: clamp(
      Number(value.workspaceWidth) || DEFAULT_PANEL_STATE.workspaceWidth,
      220,
      520,
    ),
    workspaceTab: ['files', 'artifacts', 'todos', 'logs'].includes(value.workspaceTab)
      ? value.workspaceTab
      : DEFAULT_PANEL_STATE.workspaceTab,
    statsOpen:
      typeof value.statsOpen === 'boolean'
        ? value.statsOpen
        : DEFAULT_PANEL_STATE.statsOpen,
    composerHeight: normalizeComposerHeight(value.composerHeight),
    dingtalkComposerHeight: normalizeComposerHeight(
      value.dingtalkComposerHeight,
    ),
    chatMode: ['hermes', 'dingtalk'].includes(value.chatMode)
      ? value.chatMode
      : DEFAULT_PANEL_STATE.chatMode,
    hermesProfile:
      typeof value.hermesProfile === 'string'
        ? value.hermesProfile
        : DEFAULT_PANEL_STATE.hermesProfile,
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Manual composer height: null (auto-grow) or a clamped pixel number. Any
 * other shape (pre-key localStorage, garbage) falls back to auto.
 * @param {unknown} raw
 * @returns {number|null}
 */
function normalizeComposerHeight(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Math.round(Number(raw));
  if (!Number.isFinite(parsed)) return null;
  return clamp(parsed, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT);
}

export function loadPanelState() {
  if (typeof window === 'undefined') return { ...DEFAULT_PANEL_STATE };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PANEL_STATE };
    return normalizePanelState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PANEL_STATE };
  }
}

export function savePanelState(state) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(normalizePanelState(state)),
    );
  } catch {
    // privacy mode / quota — ignore
  }
}

const DRAFT_PREFIX = 'workdash.hermes.chat.draft:';

export function loadDraft(sessionKey = 'new') {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(`${DRAFT_PREFIX}${sessionKey}`) || '';
  } catch {
    return '';
  }
}

export function saveDraft(sessionKey = 'new', text = '') {
  if (typeof window === 'undefined') return;
  try {
    const key = `${DRAFT_PREFIX}${sessionKey}`;
    if (!text) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, text);
    }
  } catch {
    // ignore
  }
}

const LAST_CHAT_PREFIX = 'workdash.hermes.chat.last:';

// The chat to reopen after a reload, per profile. '' means a new chat.
export function loadLastChat(profile = '') {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(`${LAST_CHAT_PREFIX}${profile}`) || '';
  } catch {
    return '';
  }
}

export function saveLastChat(profile = '', sessionId = '') {
  if (typeof window === 'undefined') return;
  try {
    const key = `${LAST_CHAT_PREFIX}${profile}`;
    if (sessionId) window.localStorage.setItem(key, sessionId);
    else window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

// Busy acknowledgements must report storage failures rather than silently
// presenting a draft as consumed. Ordinary draft persistence remains best effort.
export function loadDraftStrict(sessionKey = 'new') {
  if (typeof window === 'undefined') throw new Error('Draft storage unavailable');
  return window.localStorage.getItem(`${DRAFT_PREFIX}${sessionKey}`) || '';
}
export function clearDraftStrict(sessionKey = 'new') {
  if (typeof window === 'undefined') throw new Error('Draft storage unavailable');
  window.localStorage.removeItem(`${DRAFT_PREFIX}${sessionKey}`);
}
