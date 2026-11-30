import HermesChatClient from '@/components/hermes/HermesChatClient';
import { getTaskStatusPartitions } from '@/lib/hermes/taskStatusConfig';
import { LAB_MODE } from '@/lib/labMode';

export const metadata = {
  title: 'Chat - WorkDash',
};

export const dynamic = 'force-dynamic';

export default function ChatPage() {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <HermesChatClient statusPartitions={getTaskStatusPartitions()} labMode={LAB_MODE} />
    </div>
  );
}
