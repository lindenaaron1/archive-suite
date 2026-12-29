import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SfArea, ToastProvider } from './ui';
import './app.css';
import { App, Starting } from './App';
import { SessionProvider } from './lib/session';
import { BrokenProgram } from './parts/broken';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SfArea className="as"><ToastProvider><BrokenProgram><SessionProvider waiting={(error, again) => <Starting error={error} again={again} />}><App /></SessionProvider></BrokenProgram></ToastProvider></SfArea>
  </StrictMode>,
);

// Takes what the phone's Share menu sends. Without it everything else works the same.
if ('serviceWorker' in navigator) window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => undefined); });
