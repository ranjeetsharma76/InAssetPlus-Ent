import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function PageContainer({ children, routeKey }: { children: ReactNode; routeKey: string }) {
  const contentRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0, behavior: 'instant' });
  }, [routeKey]);

  return (
    <main ref={contentRef} className="ap-main-content flex-1 min-w-0 min-h-0">
      <div className="ap-page-container">{children}</div>
    </main>
  );
}
