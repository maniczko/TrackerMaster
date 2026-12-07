import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import Widget from './Widget';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import './app.css';
import { startTheme } from './theme';
import ErrorBoundary from './ErrorBoundary';
import { startErrorLog } from './errorLog';
import { startBackdrop, startWindowTheme } from './backdrop';

// Premium phase 5: the theme is set before the first render, so a dark window never flashes light.
startTheme();

const root = document.getElementById('root');
if (!root) throw new Error('Brak elementu aplikacji');
const label = getCurrentWindow().label;
// TM-03: errors are traced locally, and a rendering error shows a recovery screen instead of a blank window.
startErrorLog(label);
void startBackdrop(label);
startWindowTheme(label, theme => getCurrentWindow().setTheme(theme));
createRoot(root).render(<React.StrictMode><ErrorBoundary windowLabel={label} compact={label === 'widget'} onClose={label === 'widget' ? () => invoke('close_widget') : undefined}>{label === 'widget' ? <Widget /> : <App />}</ErrorBoundary></React.StrictMode>);
