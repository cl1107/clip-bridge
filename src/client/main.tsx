import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createAppQueryClient } from './queryClient';
import './styles.css';

const queryClient = createAppQueryClient();
const rootEl = document.getElementById('root');
if (rootEl) {
  const isAdminPath =
    window.location.pathname === '/admin' || window.location.pathname.startsWith('/admin/');
  const loadView = isAdminPath
    ? import('./components/AdminConsole').then((m) => m.AdminConsole)
    : import('./App').then((m) => m.App);

  const root = createRoot(rootEl);
  void loadView.then((View) => {
    root.render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <View />
        </QueryClientProvider>
      </StrictMode>,
    );
  });
}
