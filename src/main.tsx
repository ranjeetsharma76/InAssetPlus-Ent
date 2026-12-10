import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ThemeProvider } from './components/theme/ThemeProvider.tsx';
import { ErrorBoundary } from './components/ui/ErrorBoundary.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary scope="root">
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </ErrorBoundary>
);
