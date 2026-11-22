import { createRoot } from 'react-dom/client';
import Card from './Card.jsx';
import './card.css';

// Opened in a normal browser (npm run dev) there is no Electron bridge, so load a fake one.
// Not wrapped in StrictMode on purpose: window.lysten.on() has no "off", so a double
// effect run would register every listener twice.
async function start() {
  if (!window.lysten) await import('./mock.js');
  createRoot(document.getElementById('root')).render(<Card />);
}
start();
