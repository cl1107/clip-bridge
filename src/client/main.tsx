import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AdminConsole } from './components/AdminConsole';
import './styles.css';

const rootEl = document.getElementById('root');
if (rootEl) {
  const isAdminPath =
    window.location.pathname === '/admin' || window.location.pathname.startsWith('/admin/');
  createRoot(rootEl).render(
    <StrictMode>{isAdminPath ? <AdminConsole /> : <App />}</StrictMode>,
  );
}
