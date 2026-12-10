import React, { useMemo, useState } from 'react';
import { GitBranch, AlertTriangle, ArrowRight, ShieldCheck, Layers } from 'lucide-react';
import { ItamHardwareRecord } from '../../types/itamEam.ts';

interface CmdbLinkItem {
  id: number;
  source_asset_id: number;
  target_asset_id: number;
  relationship_type: string;
  criticality: string;
  source_asset_number?: string;
  source_asset_name?: string;
  target_asset_number?: string;
  target_asset_name?: string;
  notes?: string;
}

interface CmdbTopologyGraphProps {
  links: CmdbLinkItem[];
  hardware: ItamHardwareRecord[];
}

export const CmdbTopologyGraph: React.FC<CmdbTopologyGraphProps> = ({ links, hardware }) => {
  const [selectedAssetId, setSelectedAssetId] = useState<number | null>(null);

  const hwMap = useMemo(() => {
    const m = new Map<number, ItamHardwareRecord>();
    for (const h of hardware || []) m.set(h.id, h);
    return m;
  }, [hardware]);

  const { nodes, effectiveSelectedId, upstreamLinks, downstreamLinks, blastRadiusCount } = useMemo(() => {
    const nodeMap = new Map<
      number,
      {
        id: number;
        assetNumber: string;
        name: string;
        category: string;
        inDegree: number;
        outDegree: number;
        maxCrit: string;
      }
    >();

    const critRank: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };
    const higherCrit = (a: string, b: string) =>
      (critRank[a] || 0) >= (critRank[b] || 0) ? a : b;

    for (const l of links || []) {
      const sHw = hwMap.get(l.source_asset_id);
      const tHw = hwMap.get(l.target_asset_id);

      const sNode = nodeMap.get(l.source_asset_id) || {
        id: l.source_asset_id,
        assetNumber: l.source_asset_number || sHw?.asset_number || `#${l.source_asset_id}`,
        name: l.source_asset_name || sHw?.name || 'Configuration Item',
        category: sHw?.category_name || 'IT CI',
        inDegree: 0,
        outDegree: 0,
        maxCrit: l.criticality || 'MEDIUM',
      };
      sNode.outDegree += 1;
      sNode.maxCrit = higherCrit(sNode.maxCrit, l.criticality || 'MEDIUM');
      nodeMap.set(l.source_asset_id, sNode);

      const tNode = nodeMap.get(l.target_asset_id) || {
        id: l.target_asset_id,
        assetNumber: l.target_asset_number || tHw?.asset_number || `#${l.target_asset_id}`,
        name: l.target_asset_name || tHw?.name || 'Configuration Item',
        category: tHw?.category_name || 'IT CI',
        inDegree: 0,
        outDegree: 0,
        maxCrit: l.criticality || 'MEDIUM',
      };
      tNode.inDegree += 1;
      tNode.maxCrit = higherCrit(tNode.maxCrit, l.criticality || 'MEDIUM');
      nodeMap.set(l.target_asset_id, tNode);
    }

    const sortedNodes = Array.from(nodeMap.values()).sort(
      (a, b) => b.inDegree - a.inDegree || b.outDegree - a.outDegree
    );

    const activeId =
      selectedAssetId && nodeMap.has(selectedAssetId) ? selectedAssetId : sortedNodes[0]?.id ?? null;

    const up = activeId ? links.filter((l) => l.source_asset_id === activeId) : [];
    const down = activeId ? links.filter((l) => l.target_asset_id === activeId) : [];

    // BFS transitive blast radius if activeId fails
    const visited = new Set<number>();
    if (activeId) {
      const queue = [activeId];
      while (queue.length > 0) {
        const curr = queue.shift()!;
        for (const l of links) {
          if (l.target_asset_id === curr && !visited.has(l.source_asset_id) && l.source_asset_id !== activeId) {
            visited.add(l.source_asset_id);
            queue.push(l.source_asset_id);
          }
        }
      }
    }

    return {
      nodes: sortedNodes,
      effectiveSelectedId: activeId,
      upstreamLinks: up,
      downstreamLinks: down,
      blastRadiusCount: visited.size,
    };
  }, [links, hwMap, selectedAssetId]);

  if (!links || links.length === 0) {
    return null;
  }

  const activeNode = nodes.find((n) => n.id === effectiveSelectedId);

  return (
    <div className="lg:col-span-3 p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
            <GitBranch className="w-4 h-4" />
          </div>
          <div>
            <h4 className="text-xs font-bold uppercase tracking-wide text-slate-800 dark:text-slate-100">
              Interactive CMDB Dependency &amp; Blast-Radius Explorer
            </h4>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Select any configuration item to trace upstream providers and downstream outage blast radius
            </p>
          </div>
        </div>
        {activeNode && (
          <div
            className={`px-3 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1.5 border ${
              blastRadiusCount > 0
                ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
            }`}
          >
            {blastRadiusCount > 0 ? <AlertTriangle className="w-3.5 h-3.5" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            <span>
              Impact Radius: {blastRadiusCount} dependent CI{blastRadiusCount === 1 ? '' : 's'} affected if{' '}
              {activeNode.assetNumber} goes offline
            </span>
          </div>
        )}
      </div>

      {/* Node selector pills */}
      <div className="flex flex-wrap gap-1.5">
        {nodes.map((node) => {
          const isSelected = node.id === effectiveSelectedId;
          return (
            <button
              key={node.id}
              type="button"
              onClick={() => setSelectedAssetId(node.id)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] border transition cursor-pointer ${
                isSelected
                  ? 'bg-blue-600 text-white border-blue-600 font-bold shadow-xs'
                  : 'bg-slate-50 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-400'
              }`}
            >
              <span className="font-mono">{node.assetNumber}</span>
              <span className="opacity-80 truncate max-w-[140px]">{node.name}</span>
              {node.inDegree > 0 && (
                <span
                  className={`px-1 rounded text-[9px] font-mono ${
                    isSelected ? 'bg-white/20 text-white' : 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                  }`}
                  title="Downstream dependents"
                >
                  {node.inDegree} dep
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* 3-Column Dependency Flow View: Downstream Impacted -> Selected Focal Node -> Upstream Dependencies */}
      {activeNode && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-stretch pt-1">
          {/* Left: Downstream Dependents (Impacted if focal fails) */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-3 space-y-2">
            <div className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-300 flex items-center justify-between">
              <span>Downstream Impacted ({downstreamLinks.length})</span>
              <span>Depends on focal</span>
            </div>
            {downstreamLinks.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-slate-400">Leaf CI — no direct dependents</div>
            ) : (
              downstreamLinks.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => setSelectedAssetId(l.source_asset_id)}
                  className="w-full text-left p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 transition cursor-pointer flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[11px] font-bold text-slate-900 dark:text-slate-100 truncate">
                      {l.source_asset_number || `#${l.source_asset_id}`}
                    </div>
                    <div className="text-[10px] text-slate-500 truncate">{l.source_asset_name}</div>
                  </div>
                  <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 shrink-0">
                    {l.relationship_type}
                  </span>
                </button>
              ))
            )}
          </div>

          {/* Center: Focal Node */}
          <div className="rounded-xl border-2 border-blue-500 bg-blue-50/40 dark:bg-blue-950/30 p-4 flex flex-col justify-center items-center text-center space-y-2">
            <div className="w-9 h-9 rounded-full bg-blue-600 text-white flex items-center justify-center shadow-xs">
              <Layers className="w-4 h-4" />
            </div>
            <div className="font-mono text-xs font-extrabold text-blue-700 dark:text-blue-300">
              {activeNode.assetNumber}
            </div>
            <div className="text-sm font-bold text-slate-900 dark:text-slate-100">{activeNode.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {activeNode.category} · Criticality: <strong className="text-slate-800 dark:text-slate-200">{activeNode.maxCrit}</strong>
            </div>
            <div className="flex items-center gap-3 text-[10px] font-mono text-slate-500 pt-1">
              <span>← {downstreamLinks.length} Incoming</span>
              <ArrowRight className="w-3 h-3 text-blue-500" />
              <span>{upstreamLinks.length} Outgoing →</span>
            </div>
          </div>

          {/* Right: Upstream Providers */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-3 space-y-2">
            <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300 flex items-center justify-between">
              <span>Upstream Dependencies ({upstreamLinks.length})</span>
              <span>Focal relies on</span>
            </div>
            {upstreamLinks.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-slate-400">Root infrastructure — zero upstream links</div>
            ) : (
              upstreamLinks.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  onClick={() => setSelectedAssetId(l.target_asset_id)}
                  className="w-full text-left p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 transition cursor-pointer flex items-center justify-between gap-2"
                >
                  <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 shrink-0">
                    {l.relationship_type}
                  </span>
                  <div className="min-w-0 text-right">
                    <div className="font-mono text-[11px] font-bold text-slate-900 dark:text-slate-100 truncate">
                      {l.target_asset_number || `#${l.target_asset_id}`}
                    </div>
                    <div className="text-[10px] text-slate-500 truncate">{l.target_asset_name}</div>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
