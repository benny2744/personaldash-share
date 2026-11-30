export const dynamic = 'force-dynamic';

import FilesClient from '@/components/files/FilesClient';
import { LAB_MODE } from '@/lib/labMode';
import config from '@/lib/config';
import { fileHostRoots, hostHome, hostBrainDir, hostExchangeDir } from '@/lib/hostPaths';

export const metadata = {
  title: 'Files - WorkDash',
};

export default function FilesPage() {
  const hostRoots = fileHostRoots({ lab: LAB_MODE, labRoot: process.env.PERSONALDASH_LAB_ROOT, exchangePath: config.exchangePath, vaultPath: config.vaultPath, home: hostHome(), exchange: hostExchangeDir(), vault: hostBrainDir() });
  return <FilesClient labMode={LAB_MODE} hostRoots={hostRoots} />;
}
