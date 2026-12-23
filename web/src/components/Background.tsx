import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import "./background.css";

type Wallpaper = { id: string; file: File; preview: string };
type Library = { items: Wallpaper[]; selected: string };
const initial: Library = { items: [], selected: "aurora" };
const presets = [
  { id: "aurora", name: "Aurora" },
  { id: "meadow", name: "Meadow" },
  { id: "plain", name: "Solid" },
];

// Read and modify the latest collection in one transaction across tabs.
function library(change?: (current: Library) => Library): Promise<Library> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("openhack-backgrounds", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("wallpapers");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("wallpapers", change ? "readwrite" : "readonly");
      db.close();
      const store = tx.objectStore("wallpapers");
      const read = store.get("collection");
      let result: Library;
      read.onsuccess = () => {
        const current = read.result ?? initial;
        result = change ? change(current) : current;
        if (change) store.put(result, "collection");
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    };
  });
}

const formats = "image/png,image/jpeg,image/webp,image/avif,video/mp4,video/webm";
async function thumbnail(file: File) {
  if (!formats.split(",").includes(file.type)) throw new Error("Unsupported file type.");
  const media = file.type.startsWith("video/") ? document.createElement("video") : new Image();
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Timeout")), 15000);
      const finish = () => { clearTimeout(timer); resolve(); };
      media.onerror = () => { clearTimeout(timer); reject(new Error("Decode failed")); };
      if (media instanceof HTMLVideoElement) {
        media.muted = true;
        media.preload = "auto";
        media.onloadeddata = finish;
      } else media.onload = finish;
      media.src = url;
    });
    const width = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth;
    const height = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight;
    if (!width || !height) throw new Error("Empty media");
    const canvas = document.createElement("canvas");
    canvas.width = 384;
    canvas.height = 216;
    const scale = Math.max(384 / width, 216 / height);
    const w = width * scale;
    const h = height * scale;
    canvas.getContext("2d")!.drawImage(media, (384 - w) / 2, (216 - h) / 2, w, h);
    return canvas.toDataURL("image/jpeg", .84);
  } finally {
    media.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

function useLibrary() {
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    library().then(value => { if (active) setData(value); })
      .catch(() => { if (active) setError("Browser storage unavailable."); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function save(change: (current: Library) => Library) {
    setBusy(true);
    setError("");
    try {
      setData(await library(change));
    } catch {
      setError("Could not save. Check browser storage and available space.");
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File) {
    setBusy(true);
    try {
      const item = { id: crypto.randomUUID(), file, preview: await thumbnail(file) };
      await save(current => ({ items: [...current.items, item], selected: item.id }));
    } catch {
      setError("Choose a playable MP4 or WebM, or a PNG, JPEG, WebP or AVIF image.");
      setBusy(false);
    }
  }
  return { data, busy, error, save, upload };
}

const BackgroundContext = createContext<ReturnType<typeof useLibrary> | null>(null);

function WallpaperLayer({ item, meadow }: { item?: Wallpaper; meadow?: string }) {
  const [uploaded, setSrc] = useState("");
  const src = meadow ? `/meadow-${meadow}.mp4` : uploaded;
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!item) return;
    const url = URL.createObjectURL(item.file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [item]);
  useEffect(() => {
    const player = video.current;
    if (!player || !src) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    function sync() {
      if (document.hidden || reduced.matches) player!.pause();
      else void player!.play().catch(() => {});
    }
    sync();
    reduced.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [src]);
  if (!src) return null;
  if (meadow) {
    return <video className="wallpaper meadow" ref={video} src={src} poster={`/meadow-${meadow}.webp`}
      muted loop playsInline aria-hidden="true" />;
  }
  return item?.file.type.startsWith("video/")
    ? <video className="wallpaper" ref={video} src={src} poster={item.preview} muted loop playsInline aria-hidden="true" />
    : <img className="wallpaper" src={src} alt="" />;
}

export function BackgroundProvider({ children, theme }: { children: ReactNode; theme: "light" | "dark" }) {
  const state = useLibrary();
  const { selected, items } = state.data;
  const item = items.find(entry => entry.id === selected);
  return (
    <BackgroundContext.Provider value={state}>
      {item ? <WallpaperLayer key={item.id} item={item} /> :
        selected === "meadow" ? <WallpaperLayer key={theme} meadow={theme === "light" ? "day" : "night"} /> :
        selected === "plain" ? <div className="wallpaper" aria-hidden="true" /> :
        <div className="pixel-sky" aria-hidden="true"><i /><i /><i /></div>}
      {children}
    </BackgroundContext.Provider>
  );
}

export function BackgroundSettings() {
  const { data, busy, error, save, upload } = useContext(BackgroundContext)!;
  const input = useRef<HTMLInputElement>(null);
  const choices = [...presets, ...data.items.map(item => ({ id: item.id, name: item.file.name }))];
  return (
    <section className="settings-card">
      <div className="settings-card-header">
        <div>
          <h2>Background</h2>
          <p>Saved in this browser. Videos loop without sound.</p>
        </div>
        <input ref={input} hidden type="file" accept={formats} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }} />
        <button className="button" disabled={busy} onClick={() => input.current?.click()}>Upload media</button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="background-options">
        {choices.map(({ id, name }) => {
          const item = data.items.find(entry => entry.id === id);
          return (
            <div key={id}>
              <button className="background-option" disabled={busy} aria-pressed={id === data.selected}
                onClick={() => void save(current => ({ ...current, selected: id }))}>
                {item ? <img src={item.preview} alt="" /> : <span className={id} />}
                <strong title={name}>{name}</strong>
              </button>
              {item && <button className="background-remove" disabled={busy} aria-label={`Remove ${name}`}
                onClick={() => {
                  if (window.confirm(`Remove “${name}” from this browser?`)) {
                    void save(current => ({
                      items: current.items.filter(entry => entry.id !== id),
                      selected: current.selected === id ? "aurora" : current.selected,
                    }));
                  }
                }}>Remove</button>}
            </div>
          );
        })}
      </div>
    </section>
  );
}
