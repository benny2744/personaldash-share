export const dynamic = 'force-dynamic';

import FilesClient from '@/components/files/FilesClient';
import { LAB_MODE } from '@/lib/labMode';

export const metadata = {
  title: 'Files - WorkDash',
};

export default function FilesPage() {
  return <FilesClient labMode={LAB_MODE} />;
}
