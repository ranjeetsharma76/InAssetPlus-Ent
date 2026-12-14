import type { ReactNode } from 'react';

export function PageContainer({ children }: { children: ReactNode }) {
  return (
    <main className="ap-main-content flex-1 min-w-0 min-h-0">
      <div className="ap-page-container">{children}</div>
    </main>
  );
}
