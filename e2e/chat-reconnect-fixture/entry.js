import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { useHermesChat } from '../../hooks/useHermesChat';
import ChatWorkspace from '../../components/hermes/ChatWorkspace';
import { calls, control, protocol } from './adapters';

function Fixture() {
  const chat = useHermesChat();
  useLayoutEffect(() => {
    window.fixture.chat = chat;
    window.fixture.renderCount++;
    window.fixture.observe();
  });
  return <ChatWorkspace chat={chat} isOnline />;
}
window.fixture = {
  calls, control, protocol, renderCount: 0, violations: [], inspect: false,
  observe() {
    if (!this.inspect || (this.chat?.state.storedSessionId !== 'B' && !this.chat?.unverifiedOwner)) return;
    const input = document.querySelector('[aria-label="Message Hermes"]');
    const body = document.body.textContent;
    if (input?.value.includes('A caption') || body.includes('A-screenshot.png')) {
      this.violations.push({ render: this.renderCount, caption: input?.value || '', body });
    }
  },
};
new MutationObserver(() => window.fixture.observe()).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
createRoot(document.getElementById('root')).render(<Fixture />);
