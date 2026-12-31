'use client';

import { useChat } from '@/hooks/useChat';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import ChatWorkspace from './ChatWorkspace';

export default function HermesChatClient({ statusPartitions = [], labMode = false }) {
  const chat = useChat();
  const { isOnline } = useNetworkStatus();
  return <ChatWorkspace chat={chat} isOnline={isOnline} statusPartitions={statusPartitions} labMode={labMode} />;
}
