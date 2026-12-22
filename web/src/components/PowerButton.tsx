import { useState } from "react";
import { errorMessage, request } from "../api";
import { Button } from "./controls/Button";
import { Dialog, DialogDescription, DialogTitle } from "./controls/Dialog";

const storageKey = "openhack.dashboard.stop";
type Grant = { instanceId: string; key: string };

async function claimLaunch(): Promise<Grant | null> {
  try {
    if (location.hash.startsWith("#launch=")) {
      const ticket = location.hash.slice("#launch=".length);
      history.replaceState(history.state, "", location.pathname + location.search);
      const grant = await request<Grant>("/dashboard/launch", {
        method: "POST", body: JSON.stringify({ ticket }), redirect: "error",
      });
      sessionStorage.setItem(storageKey, JSON.stringify(grant));
      return grant;
    }
    return JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
  } catch {
    return null;
  }
}

// Consume the one-use fragment before React reads the first route.
const launch = claimLaunch();

export function PowerButton({ rail }: { rail: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function stop() {
    setBusy(true);
    try {
      const grant = await launch;
      const health = await request<{ instanceId?: string }>("/health");
      if (!grant?.key || !grant.instanceId || grant.instanceId !== health.instanceId) {
        throw new Error(import.meta.env.DEV
          ? "Open the development link printed in your terminal, or press Ctrl+C there."
          : "Open this dashboard from the Oh My OpenHack launcher, or run omoph dashboard stop.");
      }
      const result = await request<{ stopping: boolean }>("/dashboard/shutdown", {
        method: "POST", headers: { "X-Dashboard-Key": grant.key },
        body: JSON.stringify({ instanceId: grant.instanceId }), redirect: "error",
      });
      if (!result.stopping) throw new Error("Shutdown was not acknowledged.");
      window.dispatchEvent(new Event("dashboard-shutdown"));
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(false);
    }
  }
  return (
    <>
      <Button className={rail ? "sidebar-link sidebar-power" : "sidebar-power"}
        aria-label="Shut down dashboard" title="Shut down dashboard"
        onClick={() => { setError(""); setOpen(true); }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
          <path d="M12 2v9M6.5 5.8a9 9 0 1 0 11 0" />
        </svg>
      </Button>
      <Dialog open={open} onOpenChange={setOpen} dismissible={!busy}>
        <div className="dialog-header"><DialogTitle>Shut down Oh My OpenHack?</DialogTitle></div>
        <div className="dialog-body">
          <DialogDescription>This will stop the local server and interrupt active tasks in all tabs.</DialogDescription>
          {error && <p role="alert" className="error-banner">{error}</p>}
        </div>
        <div className="dialog-footer">
          <Button className="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button className="button power-confirm" disabled={busy} onClick={stop}>
            {busy ? "Shutting down…" : "Shut down"}
          </Button>
        </div>
      </Dialog>
    </>
  );
}
