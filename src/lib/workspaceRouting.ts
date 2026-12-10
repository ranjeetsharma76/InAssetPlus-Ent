import { InAssetAppId, InAssetWorkspace } from '../types/inasset.ts';
import { HUB_APP_MAP } from './hubApps.ts';

export interface ParsedWorkspaceRoute {
  workspace: InAssetWorkspace;
  tab: string;
  assetId: number | null;
}

const VALID_APPS: InAssetAppId[] = ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'];

export function buildWorkspaceHash(
  workspace: InAssetWorkspace,
  tab: string,
  assetId: number | null
): string {
  if (workspace === 'hub') return '#hub';
  if (tab === 'asset-detail' && assetId) {
    return `#${workspace}/asset/${assetId}`;
  }
  const safeTab = tab || HUB_APP_MAP[workspace].defaultTab;
  return `#${workspace}/${safeTab}`;
}

export function parseWorkspaceHash(
  rawHash: string,
  allowedApps: InAssetAppId[]
): ParsedWorkspaceRoute | null {
  const cleaned = (rawHash || '').replace(/^#\/?/, '').trim();
  if (!cleaned) return null;

  const segments = cleaned.split('/').filter(Boolean);
  if (!segments.length) return null;

  const head = segments[0].toLowerCase();

  if (head === 'hub') {
    if (allowedApps.length > 1) {
      return {
        workspace: 'hub',
        tab: HUB_APP_MAP[allowedApps[0]].defaultTab,
        assetId: null,
      };
    }
    if (allowedApps[0]) {
      return {
        workspace: allowedApps[0],
        tab: HUB_APP_MAP[allowedApps[0]].defaultTab,
        assetId: null,
      };
    }
    return null;
  }

  if (VALID_APPS.includes(head as InAssetAppId)) {
    const appId = head as InAssetAppId;
    if (!allowedApps.includes(appId)) return null;

    if (segments[1] === 'asset' && segments[2]) {
      const parsedId = Number(segments[2]);
      if (Number.isInteger(parsedId) && parsedId > 0) {
        return {
          workspace: appId,
          tab: 'asset-detail',
          assetId: parsedId,
        };
      }
    }

    const requestedTab = segments[1] || HUB_APP_MAP[appId].defaultTab;
    return {
      workspace: appId,
      tab: requestedTab,
      assetId: null,
    };
  }

  return null;
}

export function syncBrowserHash(
  workspace: InAssetWorkspace,
  tab: string,
  assetId: number | null,
  replace = false
): void {
  if (typeof window === 'undefined') return;
  const nextHash = buildWorkspaceHash(workspace, tab, assetId);
  if (window.location.hash === nextHash) return;

  if (replace) {
    window.history.replaceState(null, '', nextHash);
  } else {
    window.history.pushState(null, '', nextHash);
  }
}
