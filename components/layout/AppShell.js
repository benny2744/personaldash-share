'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useSidebarCollapsed } from './MobileNavContext';

export default function AppShell({ children }) {
  const { collapsed } = useSidebarCollapsed();
  const pathname = usePathname();
  const shellRef = useRef(null);
  const isCompactChat = pathname === '/chat' || pathname?.startsWith('/chat/');
  const isChat = isCompactChat ||
    pathname === '/chat-native' || pathname?.startsWith('/chat-native/');
  const isHermesFrame = pathname === '/hermes-frame';
  const isOpencodeFrame = pathname === '/opencode-frame';
  const isTerminal = pathname === '/terminal';

  useEffect(() => {
    const shell = shellRef.current;
    const viewport = window.visualViewport;
    if (!isCompactChat || !viewport || !shell) return;

    // Some mobile keyboards shrink only the visual viewport. Use CSS's
    // dynamic viewport when the browser already resizes the page itself.
    let frame;
    function updateViewport() {
      const input = document.activeElement;
      const keyboardOverlays = shell.contains(input) &&
        (input?.matches('textarea, input:is([type="text"], [type="search"], [type="password"], :not([type]))') ||
          input?.isContentEditable) &&
        Math.abs(viewport.scale - 1) < 0.01 &&
        window.innerHeight - viewport.height > 80;

      if (keyboardOverlays) {
        shell.style.setProperty('--chat-viewport-height', `${Math.floor(viewport.height)}px`);
      } else {
        shell.style.removeProperty('--chat-viewport-height');
      }
      shell.toggleAttribute('data-chat-keyboard', Boolean(keyboardOverlays));
    }
    function scheduleUpdate() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateViewport);
    }

    viewport.addEventListener('resize', scheduleUpdate);
    window.addEventListener('resize', scheduleUpdate);
    shell.addEventListener('focusin', scheduleUpdate);
    shell.addEventListener('focusout', scheduleUpdate);
    scheduleUpdate();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      shell.removeEventListener('focusin', scheduleUpdate);
      shell.removeEventListener('focusout', scheduleUpdate);
      shell.style.removeProperty('--chat-viewport-height');
      shell.removeAttribute('data-chat-keyboard');
    };
  }, [isCompactChat]);

  return (
    <div
      ref={shellRef}
      className="app-shell"
      data-layout="app-shell"
      data-compact-chat={isCompactChat ? '' : undefined}
      data-sidebar-collapsed={collapsed ? 'true' : 'false'}
      data-route={
        isChat
          ? 'chat'
          : isHermesFrame
            ? 'hermes-frame'
            : isOpencodeFrame
              ? 'opencode-frame'
              : isTerminal
                ? 'terminal'
                : 'default'
      }
    >
      {children}
    </div>
  );
}
