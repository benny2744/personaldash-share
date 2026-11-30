'use client';

import { useHermesChat } from '@/hooks/useHermesChat';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import ChatWorkspace from './ChatWorkspace';

export default function HermesChatClient({ statusPartitions = [], labMode = false }) {
  const chat = useHermesChat();
  const { isOnline } = useNetworkStatus();
  return <ChatWorkspace chat={chat} isOnline={isOnline} statusPartitions={statusPartitions} labMode={labMode} />;
}
