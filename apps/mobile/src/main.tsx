import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles.css';
import { initTheme } from './theme';
import { installZoomLock } from './zoom-lock';

initTheme();
installZoomLock(document);
createRoot(document.getElementById('root')!).render(<React.StrictMode><ErrorBoundary><App /></ErrorBoundary></React.StrictMode>);
