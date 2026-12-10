import React, { useMemo, useState } from 'react';
import { BookOpen, CheckCircle2, Compass, Layers, Search, ShieldCheck, X } from 'lucide-react';
import {
  STATUTORY_CATEGORY_META,
  STATUTORY_RULES_CATALOG,
  StatutoryRuleCategory,
} from '../../data/statutoryRulesCatalog.ts';
import {
  PLATFORM_AREA_META,
  PLATFORM_LOGIC_GUIDE,
  PlatformGuideArea,
} from '../../data/platformLogicGuide.ts';

interface StatutoryRulesGuideModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: 'statutory' | 'platform';
  initialCategory?: StatutoryRuleCategory | 'ALL';
  initialPlatformArea?: PlatformGuideArea | 'ALL';
  pageTitleHint?: string;
}

export const StatutoryRulesGuideModal: React.FC<StatutoryRulesGuideModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'statutory',
  initialCategory = 'ALL',
  initialPlatformArea = 'ALL',
  pageTitleHint,
}) => {
  const [activeTab, setActiveTab] = useState<'statutory' | 'platform'>(initialTab);
  const [selectedCategory, setSelectedCategory] = useState<StatutoryRuleCategory | 'ALL'>(initialCategory);
  const [selectedArea, setSelectedArea] = useState<PlatformGuideArea | 'ALL'>(initialPlatformArea);
  const [searchQuery, setSearchQuery] = useState('');

  React.useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setSelectedCategory(initialCategory);
      setSelectedArea(initialPlatformArea);
    }
  }, [isOpen, initialTab, initialCategory, initialPlatformArea]);

  const filteredPlatformGuides = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return PLATFORM_LOGIC_GUIDE.filter((g) => {
      if (selectedArea !== 'ALL' && g.area !== selectedArea) return false;
      if (!q) return true;
      return (
        g.title.toLowerCase().includes(q) ||
        g.areaLabel.toLowerCase().includes(q) ||
        g.summary.toLowerCase().includes(q) ||
        g.whereUsed.some((w) => w.toLowerCase().includes(q)) ||
        g.keyRules.some((r) => r.toLowerCase().includes(q)) ||
        Boolean(g.precedenceOrExample?.steps.some((s) => s.toLowerCase().includes(q)))
      );
    });
  }, [selectedArea, searchQuery]);

  const filteredRules = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return STATUTORY_RULES_CATALOG.filter((rule) => {
      if (selectedCategory !== 'ALL' && rule.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        rule.actTitle.toLowerCase().includes(q) ||
        rule.sectionCode.toLowerCase().includes(q) ||
        rule.ruleTitle.toLowerCase().includes(q) ||
        rule.summary.toLowerCase().includes(q) ||
        rule.pagesWhereApplied.some((p) => p.toLowerCase().includes(q)) ||
        rule.howAssetPlusEnforces.some((h) => h.toLowerCase().includes(q))
      );
    });
  }, [selectedCategory, searchQuery]);

  if (!isOpen) return null;

  const categories = Object.keys(STATUTORY_CATEGORY_META) as StatutoryRuleCategory[];
  const platformAreas = Object.keys(PLATFORM_AREA_META) as PlatformGuideArea[];

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Platform Logic & Statutory Rules Documentation"
    >
      <div className="w-full max-w-4xl max-h-[88vh] ap-surface border rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b ap-divider flex items-start justify-between gap-4 shrink-0">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold ap-text">
                AssetPlus Platform Logic &amp; Statutory Rules Guide
              </h2>
              <p className="text-xs ap-text-muted mt-0.5">
                {pageTitleHint
                  ? `Showing operational instructions & Indian statutory rules for ${pageTitleHint}.`
                  : 'Complete reference of Branding/Logo precedence, Multi-Site Scope, Exports, RBAC, and Indian Statutory Rules.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg ap-text-muted hover:bg-[var(--ap-surface-hover)] cursor-pointer shrink-0"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Switcher Tabs + Search */}
        <div className="px-5 py-3 border-b ap-divider ap-surface-subtle space-y-2.5 shrink-0">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-white dark:bg-slate-900 border ap-divider self-start">
              <button
                type="button"
                onClick={() => setActiveTab('platform')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer transition ${
                  activeTab === 'platform'
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'ap-text-muted hover:ap-text'
                }`}
              >
                <Compass className="w-3.5 h-3.5" />
                <span>Platform &amp; Admin Logic ({PLATFORM_LOGIC_GUIDE.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('statutory')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer transition ${
                  activeTab === 'statutory'
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'ap-text-muted hover:ap-text'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Indian Gov &amp; Statutory Rules ({STATUTORY_RULES_CATALOG.length})</span>
              </button>
            </div>

            <div className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 ap-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  activeTab === 'platform'
                    ? 'Search logos, branding, site scope, exports, passwords...'
                    : 'Search section, Act, or page (180 days, Sec 50, Sch III, 18(6))...'
                }
                className="w-full pl-9 pr-3 py-1.5 rounded-lg border ap-input text-xs"
              />
            </div>
          </div>

          {activeTab === 'platform' ? (
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSelectedArea('ALL')}
                className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition ${
                  selectedArea === 'ALL'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white dark:bg-slate-900 border ap-divider ap-text-muted hover:ap-text'
                }`}
              >
                All Topics ({PLATFORM_LOGIC_GUIDE.length})
              </button>
              {platformAreas.map((area) => {
                const meta = PLATFORM_AREA_META[area];
                const count = PLATFORM_LOGIC_GUIDE.filter((g) => g.area === area).length;
                return (
                  <button
                    key={area}
                    type="button"
                    onClick={() => setSelectedArea(area)}
                    className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition ${
                      selectedArea === area
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white dark:bg-slate-900 border ap-divider ap-text-muted hover:ap-text'
                    }`}
                  >
                    {meta.shortLabel} ({count})
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSelectedCategory('ALL')}
                className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition ${
                  selectedCategory === 'ALL'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white dark:bg-slate-900 border ap-divider ap-text-muted hover:ap-text'
                }`}
              >
                All Acts &amp; Rules ({STATUTORY_RULES_CATALOG.length})
              </button>
              {categories.map((cat) => {
                const meta = STATUTORY_CATEGORY_META[cat];
                const count = STATUTORY_RULES_CATALOG.filter((r) => r.category === cat).length;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition ${
                      selectedCategory === cat
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white dark:bg-slate-900 border ap-divider ap-text-muted hover:ap-text'
                    }`}
                  >
                    {meta.shortLabel} ({count})
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Cards Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {activeTab === 'platform' ? (
            filteredPlatformGuides.length === 0 ? (
              <div className="py-12 text-center text-xs ap-text-muted">
                No matching platform guide topics found for &ldquo;{searchQuery}&rdquo;.
              </div>
            ) : (
              filteredPlatformGuides.map((guide) => {
                const areaMeta = PLATFORM_AREA_META[guide.area];
                return (
                  <div
                    key={guide.id}
                    className="rounded-xl border ap-divider bg-white dark:bg-slate-900/80 p-4 space-y-3 shadow-2xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${areaMeta.badgeClass}`}>
                          {areaMeta.label}
                        </span>
                        <h3 className="text-sm font-bold ap-text">{guide.title}</h3>
                      </div>
                    </div>

                    <p className="text-xs ap-text-muted leading-relaxed">{guide.summary}</p>

                    <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1.5">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        How It Works &amp; Rules
                      </div>
                      <ul className="space-y-1 text-xs ap-text">
                        {guide.keyRules.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    {guide.precedenceOrExample && (
                      <div className="p-3 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/35 border border-indigo-200/80 dark:border-indigo-800/70 space-y-1.5">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                          {guide.precedenceOrExample.heading}
                        </div>
                        <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-200">
                          {guide.precedenceOrExample.steps.map((step, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="font-mono text-[10px] font-bold text-indigo-600 dark:text-indigo-400 mt-0.5">
                                {i + 1}.
                              </span>
                              <span>{step}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] pt-0.5">
                      <span className="font-semibold ap-text-subtle">Where to find:</span>
                      {guide.whereUsed.map((loc) => (
                        <span
                          key={loc}
                          className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium"
                        >
                          {loc}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })
            )
          ) : filteredRules.length === 0 ? (
            <div className="py-12 text-center text-xs ap-text-muted">
              No matching statutory rules found for &ldquo;{searchQuery}&rdquo;.
            </div>
          ) : (
            filteredRules.map((rule) => {
              const catMeta = STATUTORY_CATEGORY_META[rule.category];
              return (
                <div
                  key={rule.id}
                  className="rounded-xl border ap-divider bg-white dark:bg-slate-900/80 p-4 space-y-3 shadow-2xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${catMeta.badgeClass}`}
                        >
                          {rule.actTitle}
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                          {rule.sectionCode}
                        </span>
                      </div>
                      <h3 className="text-sm font-bold ap-text">{rule.ruleTitle}</h3>
                    </div>

                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shrink-0">
                      <CheckCircle2 className="w-3 h-3" />
                      Active in System
                    </span>
                  </div>

                  <p className="text-xs ap-text-muted leading-relaxed">{rule.summary}</p>

                  <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      How AssetPlus Enforces &amp; Computes This Rule
                    </div>
                    <ul className="space-y-1 text-xs ap-text">
                      {rule.howAssetPlusEnforces.map((item, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] pt-0.5">
                    <span className="font-semibold ap-text-subtle">Applies on pages:</span>
                    {rule.pagesWhereApplied.map((page) => (
                      <span
                        key={page}
                        className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium"
                      >
                        {page}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t ap-divider ap-surface-subtle flex items-center justify-between gap-3 text-[11px] ap-text-muted shrink-0">
          <span>
            Note: Statutory computations assist financial close, Form 3CD &amp; CARO audits; review final statutory filings with your Chartered Accountant.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg ap-btn-primary text-xs font-semibold cursor-pointer shrink-0"
          >
            Close Guide
          </button>
        </div>
      </div>
    </div>
  );
};
