import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { sharedFontRegistry } from '../layers/FontRegistry';
import { App } from './App';
import { HeadlessExportView } from './headless/HeadlessExportView';
import { initLocale } from './i18n/locale';
import { initPrismMotion } from './theme/prismMotion';
import { initSkins } from './theme/skins';
import './styles.css';
import './styles/timeline.css';
import './theme/skin-themes.css';

initSkins();
initLocale();
sharedFontRegistry.registerBundledFonts();

const isHeadlessExport =
  new URLSearchParams(window.location.search).get('headlessExport') === '1';

if (!isHeadlessExport) {
  initPrismMotion();
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isHeadlessExport ? <HeadlessExportView /> : <App />}
  </StrictMode>,
);
