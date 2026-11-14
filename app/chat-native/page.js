import NativeChatClient from '@/components/hermes/NativeChatClient';
import { LAB_MODE } from '@/lib/labMode';
import { listTiers } from '@/lib/llmTiers';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Native Chat - WorkDash' };

export default async function NativeChatPage() {
  let tiers = [];
  try {
    tiers = await listTiers();
  } catch {
    tiers = [];
  }
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <NativeChatClient tiers={tiers} labMode={LAB_MODE} />
    </div>
  );
}
