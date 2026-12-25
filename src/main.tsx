import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'

// The desktop app serves this page with the COOP/COEP headers itself (electron/main.cjs), so it is
// cross-origin isolated from the first load and the piano model can use several CPU threads.

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
