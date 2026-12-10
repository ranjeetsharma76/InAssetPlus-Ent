import React, { useState } from 'react';
import { BookOpen } from 'lucide-react';
import { StatutoryRuleCategory } from '../../data/statutoryRulesCatalog.ts';
import { PlatformGuideArea } from '../../data/platformLogicGuide.ts';
import { StatutoryRulesGuideModal } from './StatutoryRulesGuideModal.tsx';

interface StatutoryRuleTriggerProps {
  category: StatutoryRuleCategory | 'ALL';
  initialTab?: 'statutory' | 'platform';
  initialPlatformArea?: PlatformGuideArea | 'ALL';
  label?: string;
  pageTitleHint?: string;
  ruleBookRef?: string;
}

export const StatutoryRuleTrigger: React.FC<StatutoryRuleTriggerProps> = ({
  category,
  initialTab = 'statutory',
  initialPlatformArea = 'ALL',
  label = 'Finance & Statutory Rule Book',
  pageTitleHint,
  ruleBookRef,
}) => {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800/70 bg-indigo-50/80 dark:bg-indigo-950/45 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 text-[11px] font-semibold transition cursor-pointer whitespace-nowrap"
        title={`Open Platform & Statutory Guide (${ruleBookRef || pageTitleHint || category})`}
      >
        <BookOpen className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
        {ruleBookRef && (
          <span className="hidden sm:inline font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/80 dark:bg-slate-900/80 border border-indigo-200/80 dark:border-indigo-700/60 text-indigo-800 dark:text-indigo-200">
            {ruleBookRef}
          </span>
        )}
      </button>

      <StatutoryRulesGuideModal
        isOpen={open}
        onClose={() => setOpen(false)}
        initialTab={initialTab}
        initialCategory={category}
        initialPlatformArea={initialPlatformArea}
        pageTitleHint={pageTitleHint}
      />
    </>
  );
};
