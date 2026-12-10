import React, { useMemo, useState } from 'react';
import { BookOpen, CheckCircle2, Search, ShieldCheck, X } from 'lucide-react';
import {
  STATUTORY_CATEGORY_META,
  STATUTORY_RULES_CATALOG,
  StatutoryRuleCategory,
} from '../../data/statutoryRulesCatalog.ts';

interface StatutoryRulesGuideModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialCategory?: StatutoryRuleCategory | 'ALL';
  pageTitleHint?: string;
}

export const StatutoryRulesGuideModal: React.FC<StatutoryRulesGuideModalProps> = ({
  isOpen,
  onClose,
  initialCategory = 'ALL',
  pageTitleHint,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<StatutoryRuleCategory | 'ALL'>(initialCategory);
  const [searchQuery, setSearchQuery] = useState('');

  React.useEffect(() => {
    if (isOpen) {
      setSelectedCategory(initialCategory);
    }
  }, [isOpen, initialCategory]);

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

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Statutory Rules & Government Compliance Documentation"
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
                Statutory Compliance &amp; Government Rules Documentation
              </h2>
              <p className="text-xs ap-text-muted mt-0.5">
                {pageTitleHint
                  ? `Showing Indian statutory & governance rules applicable to ${pageTitleHint}.`
                  : 'Complete reference of Indian Companies Act, Income Tax Act, GST, CARO 2020, Ind AS & ICFR rules implemented across AssetPlus Enterprise.'}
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

        {/* Search & Act Filters */}
        <div className="px-5 py-3 border-b ap-divider ap-surface-subtle space-y-2.5 shrink-0">
          <div className="relative">
            <Search className="w-3.5 h-3.5 ap-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search section, Act, or page (e.g., 180 days, Sec 50, Schedule III, CARO, 18(6), 5% residual, extra shift)..."
              className="w-full pl-9 pr-3 py-2 rounded-lg border ap-input text-xs"
            />
          </div>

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
        </div>

        {/* Rule Cards Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {filteredRules.length === 0 ? (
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
