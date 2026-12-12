import type { ProjectResourceDto } from '@overlord/contract';

import { getDesktopBridge } from './desktop-chrome.ts';

export async function writeLocalProjectMetadata({
  directoryPath,
  projectId,
  projectName,
  resource
}: {
  directoryPath: string;
  projectId: string;
  projectName?: string | null;
  resource: ProjectResourceDto;
}): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge) return;
  await bridge.writeProjectMetadata({
    directoryPath,
    projectId,
    projectName,
    resourceId: resource.id,
    resourceKey: resource.resourceKey,
    executionTargetId: resource.executionTargetId,
    isPrimary: resource.isPrimary
  });
}
