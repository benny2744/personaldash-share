import { countPendingDelegations } from './chatReducer.js';

export const CHAT_COMMANDS = [
  { name: 'help', description: 'Show available commands' },
  { name: 'status', description: 'Show current session status' },
  { name: 'usage', description: 'Show available usage snapshot' },
  { name: 'new', description: 'Create a new session' },
  { name: 'reset', description: 'Create a new session' },
  { name: 'title', description: 'Rename the current session' },
  { name: 'model', description: 'Select a model by ID' },
  { name: 'compress', description: 'Unavailable in custom chat' },
  { name: 'compact', description: 'Unavailable in custom chat' },
];

const extensionMenus = [
  { name: 'skills', category: 'Skills', description: 'Find skill commands', argHint: '[search]' },
  { name: 'plugins', category: 'Plugins', description: 'Find plugin commands', argHint: '[search]' },
  { name: 'mcp', category: 'MCP', description: 'Show servers, list tools, or request a tool in chat', argHint: '[status | tools <server> | use <server> <request>]' },
];

export function extensionCommands(catalog) {
  const rows = new Map();
  const reserved = new Set([...CHAT_COMMANDS, ...extensionMenus].map(row => row.name));
  const categories = Array.isArray(catalog?.categories) ? catalog.categories : [];
  // Quick commands dispatch before plugins and skills. A collision can have
  // completely different effects, so only expose unambiguous extension names.
  for (const category of categories) {
    if (category?.name === 'Plugin commands' || !Array.isArray(category?.pairs)) continue;
    for (const pair of category.pairs) {
      if (typeof pair?.[0] === 'string') reserved.add(pair[0].slice(1).toLowerCase());
    }
  }
  const descriptions = new Map();
  for (const pair of Array.isArray(catalog?.pairs) ? catalog.pairs : []) {
    if (typeof pair?.[0] === 'string' && typeof pair[1] === 'string') descriptions.set(pair[0].toLowerCase(), pair[1]);
  }
  function add(token, category, description) {
    if (typeof token !== 'string' || !/^\/[^\s/]{1,80}$/u.test(token)) return;
    const name = token.slice(1).toLowerCase();
    if (reserved.has(name) || rows.has(name)) return;
    rows.set(name, { name, category, description: String(description || descriptions.get(token.toLowerCase()) || '').slice(0, 200) });
  }
  for (const category of categories) {
    if (category?.name !== 'Plugin commands' || !Array.isArray(category.pairs)) continue;
    for (const pair of category.pairs) add(pair?.[0], 'Plugin', pair?.[1]);
  }
  for (const key of Object.keys(catalog?.skills || {})) add(key, 'Skill');
  return [...rows.values()];
}

export function curateCommandPalette(catalog, query = '') {
  const rows = [...extensionMenus, ...extensionCommands(catalog)];
  if (query) rows.push(...CHAT_COMMANDS.filter(row => !['compress', 'compact'].includes(row.name)));
  return rows.filter(row => row.name.startsWith(query));
}

export function parseChatInput(input, catalog) {
  const text = String(input || '').trim();
  if (text.startsWith('//')) return { kind: 'message', text: text.slice(1) };
  if (!text.startsWith('/')) return { kind: 'message', text };
  if (!/^\/[^\s/]*(?:\s|$)/.test(text)) return { kind: 'message', text };
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return { kind: 'unknown' };
  const name = match[1].toLowerCase();
  const arg = (match[2] || '').trim();
  if (extensionMenus.some(row => row.name === name) || extensionCommands(catalog).some(row => row.name === name)) {
    return { kind: 'extension', name, arg };
  }
  if (!CHAT_COMMANDS.some((command) => command.name === name)) return { kind: 'unknown' };
  return { kind: 'command', name, arg };
}

export function isRunStatusActive(state) {
  return state.connectionState === 'open' && Boolean(state.runStatus) &&
    (state.runStatus.kind === 'compacting' || (state.running && state.runStatus.kind === 'working'));
}

// Display only server-provided, bounded progress; zero is a real value.
export function formatToolProgress(tool = {}) {
  let quantity = '';
  if (Number.isFinite(tool.progress) && Number.isFinite(tool.total) && tool.progress >= 0 && tool.total > 0 && tool.progress <= tool.total && tool.total <= Number.MAX_SAFE_INTEGER) quantity = `${tool.progress}/${tool.total}`;
  else if (Number.isFinite(tool.percent) && tool.percent >= 0 && tool.percent <= 100) quantity = `${tool.percent}%`;
  const message = typeof tool.message === 'string' ? tool.message.slice(0, 160) : '';
  return [quantity, message].filter(Boolean).join(' — ');
}

export function selectRunStatus(state, { attachments = 0, submitting = false, now = Date.now() } = {}) {
  const parts = [];
  if (state.connectionState !== 'open') parts.push(`Gateway ${state.connectionState === 'closed' ? 'disconnected' : state.connectionState || 'connecting'}`);
  else parts.push('Connected');
  parts.push(state.switching ? 'Switching session' : state.liveSessionId ? 'Session connected' : 'New chat');
  if (attachments) parts.push(`${attachments} attachment${attachments === 1 ? '' : 's'} staged`);
  if (submitting) parts.push('Submitting');
  if (state.approval) parts.push('Waiting for approval');
  else if (state.clarify) parts.push('Waiting for clarification');
  else if (state.sudo || state.secret) parts.push('Waiting for input');
  else if (state.runStatus?.kind === 'compacting' && state.connectionState === 'open') parts.push('Compacting');
  else if (state.running && state.connectionState === 'open') {
    const tool = [...(state.tools || [])].reverse().find((item) => item.status === 'running' && (!state.activeTurnId || item.turn_id === state.activeTurnId));
    if (tool) {
      const progress = formatToolProgress(tool);
      parts.push(`${String(tool.name || 'Tool').slice(0, 80)}${progress ? ` — ${progress}` : ''}`);
    } else parts.push(typeof state.statusText === 'string' && state.statusText ? state.statusText.slice(0, 160) : 'Working');
  } else if (countPendingDelegations(state.delegations) && state.connectionState === 'open') {
    const pending = countPendingDelegations(state.delegations);
    parts.push(`Waiting on subagents · ${pending}`);
  } else if (state.interrupted) parts.push('Interrupted');
  else if (state.error) parts.push('Error');
  if (isRunStatusActive(state)) {
    const { startedAt, lastProgressAt } = state.runStatus;
    if (Number.isFinite(startedAt)) parts.push(`Elapsed ${Math.max(0, Math.floor((now - startedAt) / 1000))}s`);
    if (Number.isFinite(lastProgressAt)) {
      if (now - lastProgressAt >= 30000) parts.push('No recent updates');
      parts.push(`Last update ${new Date(lastProgressAt).toLocaleTimeString()}`);
    }
  }
  return parts;
}

// Palette and composition take priority over either submission route.
export function composerKeyAction({ key, shiftKey, isComposing, keyCode, paletteOpen, running }) {
  if (isComposing || keyCode === 229) return 'ignore';
  if (paletteOpen && key === 'Escape') return 'palette-close';
  if (paletteOpen && (key === 'ArrowDown' || key === 'ArrowUp')) return 'palette-move';
  if (paletteOpen && (key === 'Tab' || key === 'Enter') && !shiftKey) return 'palette-select';
  if (key === 'Enter' && !shiftKey) return running ? 'queue' : 'send';
  return 'ignore';
}
