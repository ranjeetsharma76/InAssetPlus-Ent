import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ThemeProvider } from './components/theme/ThemeProvider.tsx';
import { ErrorBoundary } from './components/ui/ErrorBoundary.tsx';
import './index.css';
import { startAccessibleLabelBinder } from './lib/a11yLabelBinder.ts';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary scope="root">
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </ErrorBoundary>
);

// A-17: link visible form labels to their fields for screen readers (no visual change)
startAccessibleLabelBinder();
