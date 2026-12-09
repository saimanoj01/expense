import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import { attachRegistrationUpdates, watchServiceWorkerUpdates } from './utils/swUpdate'
import './index.css'

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  watchServiceWorkerUpdates(navigator.serviceWorker)
  const registerSw = () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: 'none' })
      .then(reg => attachRegistrationUpdates(reg, navigator.serviceWorker))
      .catch(() => {
        // Ignore registration failure in restricted webviews
      })
  }
  if (document.readyState === 'complete') {
    registerSw()
  } else {
    window.addEventListener('load', registerSw, { once: true })
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
