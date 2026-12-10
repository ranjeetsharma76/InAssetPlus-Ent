import React from 'react';
import { Loader2 } from 'lucide-react';

interface WorkspaceLoaderProps {
  label?: string;
}

export const WorkspaceLoader: React.FC<WorkspaceLoaderProps> = ({
  label = 'Loading module...',
}) => (
  <div
    className="flex items-center justify-center py-20 ap-text-muted text-xs"
    role="status"
    aria-live="polite"
  >
    <Loader2
      className="w-4 h-4 animate-spin mr-2"
      style={{ color: 'var(--ap-primary)' }}
    />
    <span>{label}</span>
  </div>
);
