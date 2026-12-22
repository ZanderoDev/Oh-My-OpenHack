import { useEffect, useState, type FormEvent } from "react";
import { Dialog, DialogDescription, DialogTitle } from "./controls/Dialog";
import { Select, type SelectOption } from "./controls/Select";
import { Input } from "./controls/Input";
import { Button } from "./controls/Button";
import { ErrorBanner } from "./ui";
import { request, errorMessage } from "../api";
import { providerLabel, type ProviderRef } from "../../../src/shared/providers";
import type { Report, SettingsView } from "../../../src/shared/contracts";
import { ProviderIcon } from "./provider-icons";
import { Play, X } from "./nucleo-icons";

/**
 * Change the provider or model of a resumable scan, then resume it. Without a
 * change the scan resumes on its saved provider and model as before.
 */
export function ChangeModelDialog({ scan, busy, onClose, onResume }: {
  scan: Report;
  busy: boolean;
  onClose: () => void;
  onResume: (override: { provider: ProviderRef; model: string }) => Promise<void>;
}) {
  const [provider, setProvider] = useState<ProviderRef>((scan.provider ?? "openai") as ProviderRef);
  const [model, setModel] = useState(scan.model);
  const [settings, setSettings] = useState<SettingsView>();
  const [error, setError] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ settings: SettingsView }>("/settings", { signal: controller.signal })
      .then((result) => setSettings(result.settings))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  const current = (scan.provider ?? "openai") as ProviderRef;
  const ready = (settings?.providers ?? []).filter((item) => item.ready).map((item) => item.id as ProviderRef);
  const options: SelectOption[] = (settings
    ? [...new Set([...ready, current])]
    : [current]
  ).map((ref) => ({
    value: ref,
    label: settings ? providerLabel(ref, settings.customEndpoints) : ref,
    icon: <ProviderIcon provider={ref} size={14} />,
  }));
  const savedModel = settings?.models?.[provider] ?? (provider === settings?.provider ? settings?.model : undefined);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!model.trim() || resuming || busy) return;
    setResuming(true);
    setError(null);
    try {
      await onResume({ provider, model: model.trim() });
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setResuming(false);
    }
  }
  const working = busy || resuming;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      dismissible={!working}
    >
      <form noValidate onSubmit={submit}>
        <div className="dialog-header">
          <DialogTitle>Change model, then resume</DialogTitle>
          <Button className="icon-button" aria-label="Close model settings" disabled={working} onClick={onClose}>
            <X size={17} />
          </Button>
        </div>
        <div className="dialog-body">
          <DialogDescription>
            Resume this scan with another provider or model. Its findings and unfinished
            work stay in place; without a change the scan keeps its saved provider and model.
          </DialogDescription>
          <div className="field">
            <span className="field-label">Provider</span>
            <Select
              aria-label="Provider"
              value={provider}
              onValueChange={(value) => setProvider(value as ProviderRef)}
              options={options}
              disabled={working}
            />
          </div>
          <label className="field" htmlFor="resume-model">
            <span className="field-label">Model</span>
            <Input
              id="resume-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="Model ID"
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={200}
              disabled={working}
              required
            />
            <small>
              {savedModel
                ? `Saved model for this provider: ${savedModel}`
                : "Type the model ID to use for the rest of this scan."}
            </small>
          </label>
          <ErrorBanner message={error} />
        </div>
        <div className="dialog-footer">
          <Button className="button" disabled={working} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" className="button primary" disabled={working || !model.trim()}>
            <Play size={11} />
            {working ? "Resuming…" : "Resume scan"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
