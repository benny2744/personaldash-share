import { extensionCommands } from './commandStatus.js';

const mcpUsage = 'Use /mcp status, /mcp tools <server>, or /mcp use <server> <request>.';

async function mcpCommand(commands, arg, current) {
  const match = /^(status|tools|use)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/.exec(arg || 'status');
  if (!match) throw new Error(mcpUsage);
  const [, action, server, request] = match;
  if (action !== 'status' && !server) throw new Error(mcpUsage);
  if (action === 'use' && !request) throw new Error(mcpUsage);
  if (action !== 'use' && request) throw new Error(mcpUsage);
  const status = await commands.mcpStatus();
  if (!Array.isArray(status?.servers)) throw new Error('MCP status unavailable.');
  const rows = status.servers.filter(row => typeof row?.name === 'string');
  const target = server && rows.find(row => row.name === server);
  if (server && !target) throw new Error('Unknown MCP server. Use /mcp status to see configured names.');
  if (action === 'status') {
    return { notice: (target ? [target] : rows).map(row =>
      `${row.name} — ${row.status || 'unknown'}${Number.isInteger(row.tools) ? ` · ${row.tools} tools` : ''}${row.needs_auth ? ' · sign-in required' : ''}`
    ).join('\n') || 'No MCP servers configured for this profile.' };
  }
  if (target.disabled || target.status === 'disabled') throw new Error(`MCP server ${server} is disabled.`);
  if (!current()) throw new Error('Session changed.');
  if (action === 'use') return { prompt: `Use the ${server} MCP server for this request:\n${request}` };
  const probe = await commands.mcpTools(server);
  if (probe?.ok !== true || !Array.isArray(probe.tools)) throw new Error(probe?.error || 'MCP tool discovery failed.');
  return { notice: probe.tools.map(tool => [tool.name, tool.description].filter(Boolean).join(' — ')).join('\n') || 'This server advertised no tools.' };
}

export async function runExtensionCommand({ commands, catalog, sessionId, name, arg, current }) {
  if (name === 'mcp') return mcpCommand(commands, arg, current);
  if (!catalog) throw new Error('The skill and plugin catalog is unavailable. Try again after reconnecting.');
  const rows = extensionCommands(catalog);
  if (name === 'skills' || name === 'plugins') {
    const category = name === 'skills' ? 'Skill' : 'Plugin';
    const query = arg.toLowerCase();
    const hits = rows.filter(row => row.category === category && (row.name + ' ' + row.description).toLowerCase().includes(query));
    const listing = hits.map(row => [`/${row.name}`, row.description].filter(Boolean).join(' — ')).join('\n');
    const warning = name === 'plugins' ? catalog.plugin_discovery_error || catalog.warning : catalog.warning;
    return { notice: [listing || `No matching ${category.toLowerCase()} commands.`, typeof warning === 'string' && warning].filter(Boolean).join('\n') };
  }
  if (!rows.some(row => row.name === name) || !sessionId || !current()) throw new Error('Command unavailable in this session.');
  const result = await commands.dispatch({ sessionId, name, arg });
  if (result?.type === 'plugin' && (result.output == null || typeof result.output === 'string')) {
    return { notice: result.output || `/${name} completed.` };
  }
  if (result?.type === 'skill' && typeof result.message === 'string' && result.message.trim()) return { prompt: result.message };
  throw new Error(`Unexpected response for /${name}. Check the session before retrying.`);
}
