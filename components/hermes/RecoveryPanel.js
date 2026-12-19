import { createElement as h } from 'react';

// Recovery evidence is deliberately outside the interactive transcript.
export default function RecoveryPanel({ messages, uncertain }) {
  const rows = messages.filter(message => message.recovery);
  if (!uncertain && !rows.length) return null;
  return h('section', { 'aria-label': 'Conversation recovery', className: 'border-t border-[var(--border)] px-4 py-2 text-sm' },
    uncertain ? h('p', { role: 'status' }, 'Some activity may be missing from saved history. Check the conversation before retrying.') : null,
    rows.length ? h('details', null,
      h('summary', null, 'Unverified earlier activity — check before retrying'),
      h('p', null, 'These observations could not be linked to saved messages.'),
      ...rows.map(message => h('div', { key: message.id, className: 'mt-2 whitespace-pre-wrap break-words' },
        h('strong', null, message.role === 'user' ? 'You: ' : 'Assistant: '), message.content)),
    ) : null,
  );
}
