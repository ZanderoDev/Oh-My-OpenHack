import { useEffect, useState, type FormEvent } from "react";
import { Dialog, DialogDescription, DialogTitle } from "./controls/Dialog";
import { Select, type SelectOption } from "./controls/Select";
import { Button } from "./controls/Button";
import { ErrorBanner } from "./ui";
import { request, errorMessage } from "../api";
import { providerLabel, type ProviderModel, type ProviderModelsResponse, type ProviderRef } from "../../../src/shared/providers";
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
  const [modelList, setModelList] = useState<{ provider: ProviderRef; models?: ProviderModel[]; error?: string }>();
  const [error, setError] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ settings: SettingsView }>("/settings", { signal: controller.signal })
      .then((result) => setSettings(result.settings))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void request<ProviderModelsResponse>(`/providers/${provider}/models`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setModelList({ provider, models: result.models });
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setModelList({ provider, error: errorMessage(failure) });
      });
    return () => controller.abort();
  }, [provider]);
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
  const list = modelList?.provider === provider ? modelList : undefined;
  const models = [...(list?.models ?? [])];
  if (model && !models.some((item) => item.id === model)) models.unshift({ id: model, label: model });
  const modelOptions: SelectOption[] = models.map((item) => ({
    value: item.id,
    label: item.label,
    detail: item.label === item.id ? undefined : item.id,
  }));
  if (!model) modelOptions.unshift({
    value: "",
    label: !list ? "Loading models…" : models.length ? "Choose a model" : "No models available",
  });
  function changeProvider(value: string) {
    const next = value as ProviderRef;
    if (next === provider) return;
    setModelList(undefined);
    setProvider(next);
    setModel(next === current ? scan.model : settings?.models?.[next] ?? (next === settings?.provider ? settings?.model : undefined) ?? "");
  }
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
              onValueChange={changeProvider}
              options={options}
              disabled={working}
            />
          </div>
          <div className="field">
            <span className="field-label">Model</span>
            <Select
              aria-label="Model"
              value={model}
              onValueChange={setModel}
              options={modelOptions}
              disabled={working || !list || models.length === 0}
            />
            <small>
              {!list ? "Loading models…" : list.error ? list.error : !models.length ? "No models listed for this provider." : "Select a model for the rest of this scan."}
            </small>
          </div>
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
