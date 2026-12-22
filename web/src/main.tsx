import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./components/controls/controls.css";
import { TooltipProvider } from "./components/controls";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { markStale } from "./stale-build";
import { UpdateNotice } from "./components/UpdateNotice";

// Vite reports a code-split file that failed to load; after an update that means this tab is stale.
// The failure still reaches the caller's fallback; the notice offers a reload instead of forcing one.
window.addEventListener("vite:preloadError", () => markStale());

const root = createRoot(document.getElementById("root")!);
window.addEventListener("dashboard-shutdown", () => {
  root.render(
    <main className="shutdown-notice" role="status">
      <h1>Shutting down Oh My OpenHack</h1>
      <p>You can close this tab.</p>
    </main>,
  );
}, { once: true });

root.render(
  <React.StrictMode>
    <ErrorBoundary where="the dashboard">
      <TooltipProvider delay={400}>
        <App />
        <UpdateNotice />
      </TooltipProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
