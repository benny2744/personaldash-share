/**
 * Serves scripted Hermes chats (`lib/hermes/chat/fixtures/gateway.js`) to a
 * browser through the routes and socket the real page uses. Several devices can
 * share the same chats. Nothing leaves the browser context.
 */
export function createGateway(chats) {
  const gateway = { chats, calls: [], sockets: new Set(), online: true, held: null, tips: {}, created: 0, historyRewrite: false };
  const now = Date.now() / 1000;
  const owner = chat => chat.profile || 'default';
  const byLive = (live, profile) => Object.values(chats).find(chat => chat.live === live && (!profile || owner(chat) === profile));
  const list = profile => Object.values(chats).filter(chat => !chat.unborn && owner(chat) === profile)
    .map((chat, i) => ({ id: chat.id, title: chat.title, last_active: now - i, last_activity_at: 1, message_count: chat.rows.length }));

  /** Cut every connection, and refuse new ones until `restore()`. */
  gateway.cut = async () => {
    gateway.online = false;
    for (const socket of gateway.sockets) await socket.close({ code: 1001 });
  };
  gateway.restore = () => { gateway.online = true; };
  /** Leave everything unanswered, as on a dead mobile network. */
  gateway.hold = () => { let release; gateway.held = new Promise(resolve => { release = resolve; }); return () => { gateway.held = null; release(); }; };

  async function rest(url) {
    const [, id, path = ''] = url.pathname.match(/^\/hermes\/api\/sessions(?:\/([^/]+)(?:\/(.+))?)?$/) || [];
    if (id === undefined) return { sessions: list(url.searchParams.get('profile') || 'default') };
    if (path === 'latest-descendant') return { session_id: gateway.tips[id] || id };
    const chat = chats[id];
    if (!chat || chat.unborn) return null;
    const client = chat.reader ||= chat.client();
    if (path === 'messages') {
      const query = name => Number(url.searchParams.get(name) || 0);
      const page = query('tool_preview_chars') ? await client.sessions.getLatestMessages(id)
        : await client.sessions.getMessages(id, { limit: query('limit') || 500, offset: query('offset') });
      return { ...page, profile: owner(chat) };
    }
    return { ...await client.sessions.get(id), title: chat.title };
  }

  function connect(socket) {
    if (!gateway.online) { void socket.close({ code: 1013 }); return; }
    gateway.sockets.add(socket);
    const clients = new Map();
    const send = frame => { if (gateway.sockets.has(socket)) socket.send(JSON.stringify({ jsonrpc: '2.0', ...frame })); };
    const on = chat => {
      if (!clients.has(chat)) {
        const client = chat.client();
        client.deliver = event => send({ method: 'event', params: event });
        clients.set(chat, client);
      }
      return clients.get(chat);
    };
    const run = async (method, params) => {
      if (method === 'session.create') {
        const chat = chats[`new-${++gateway.created}`];
        chat.unborn = false;
        on(chat);
        return { session_id: chat.live, stored_session_id: chat.id, info: { title: chat.title } };
      }
      if (method === 'session.resume') {
        const chat = chats[params.session_id];
        return { ...await on(chat).sessions.resume(chat.id), info: { title: chat.title } };
      }
      // Both fixture profiles number their live sessions separately.
      const chat = byLive(params.session_id);
      if (method === 'session.events.since') return on(chat).sessions.eventsSince(params.session_id, params.last_seen);
      if (method === 'prompt.submit') return on(chat).prompt.submit(params.session_id, params.text, params);
      if (method === 'prompt.submit_images') { on(chat); return { status: 'streaming', user_row_id: chat.begin(params.text) }; }
      if (method === 'image.attach_bytes') return { attached: true };
      if (method === 'subagent.list') return { subagents: chat?.children || [] };
      if (method === 'profiles.list') return { profiles: [{ name: 'default', display_name: 'Default', is_default: true }, { name: 'work', display_name: 'Work' }] };
      if (method === 'subagent.roster') return { sessions: [] };
      if (method === 'commands.catalog') return { pairs: [] };
      if (method === 'model.options') return { groups: [] };
      return {};
    };
    socket.onMessage(async (raw) => {
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined || !method) return;
      gateway.calls.push({ method, params });
      try {
        const result = await run(method, params || {});
        await gateway.held;
        send({ id, result });
      } catch (error) {
        send({ id, error: { code: error.code ?? -32000, message: error.message } });
      }
    });
    socket.onClose(() => {
      gateway.sockets.delete(socket);
      for (const [chat, client] of clients) chat.clients.delete(client);
    });
  }

  /** Send one browser's traffic here. */
  gateway.attach = async (context, baseURL) => {
    const { origin } = new URL(baseURL);
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!/^\/(api|hermes)\//.test(url.pathname)) return route.continue();
      await gateway.held;
      if (!gateway.online) return route.abort().catch(() => {});
      const fixed = {
        '/api/hermes/bootstrap': { configured: true, token: 'fixture', basePath: '/hermes', historyRewrite: gateway.historyRewrite },
        '/api/hermes/pins': { pins: [] }, '/api/llm-tiers': { tiers: [] },
      }[url.pathname];
      const body = fixed || (url.pathname.startsWith('/hermes/api/') ? await rest(url) : {});
      return route.fulfill(body ? { json: body } : { status: 404, json: { detail: 'Session not found' } }).catch(() => {});
    });
    await context.routeWebSocket('**/hermes/api/ws*', connect);
  };
  return gateway;
}
