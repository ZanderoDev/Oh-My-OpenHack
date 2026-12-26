#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    error::Error,
    fs, io,
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::Duration,
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

const PORT: u16 = 6969;
const SERVER_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/openhack.gz"));

struct Server(Mutex<Option<Child>>);

fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

/// Ekstrak server yang tertanam, sekali per build.
fn extract(dir: PathBuf) -> io::Result<PathBuf> {
    let stamp = &SERVER_GZ[SERVER_GZ.len() - 8..]; // CRC32 + ukuran dari gzip
    let name: String = stamp.iter().map(|b| format!("{b:02x}")).collect();
    let target = dir.join(format!("openhack-{name}.exe"));
    if !target.exists() {
        fs::create_dir_all(&dir)?;
        let partial = dir.join("openhack.partial");
        io::copy(&mut flate2::read::GzDecoder::new(SERVER_GZ), &mut fs::File::create(&partial)?)?;
        fs::rename(&partial, &target)?;
    }
    Ok(target)
}

fn stop(child: &mut Child) {
    // /T ikut mematikan proses turunan server.
    let _ = hidden("taskkill").args(["/T", "/F", "/PID", &child.id().to_string()]).status();
    let _ = child.wait();
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| -> Result<(), Box<dyn Error>> {
            let exe = extract(app.path().app_local_data_dir()?.join("bin"))?;
            let address = SocketAddr::from(([127, 0, 0, 1], PORT));
            if TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok() {
                return Err(format!("Port {PORT} sedang dipakai. Tutup dashboard yang lain dulu.").into());
            }
            let child = hidden(exe)
                .args(["dashboard", "--port", &PORT.to_string(), "--no-open"])
                .env("OPENHACK_NO_UPDATE_CHECK", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            app.manage(Server(Mutex::new(Some(child))));

            let handle = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Oh My OpenHack")
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 600.0)
                .disable_drag_drop_handler()
                .on_new_window(move |url, _| {
                    if matches!(url.scheme(), "http" | "https") {
                        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            thread::spawn(move || {
                for _ in 0..300 {
                    if TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok() {
                        let url = format!("http://127.0.0.1:{PORT}/").parse().expect("URL valid");
                        let _ = window.navigate(url);
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                let _ = window.eval("document.body.textContent='Server gagal dijalankan. Tutup lalu buka lagi.'");
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("gagal menjalankan aplikasi");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(server) = app.try_state::<Server>() {
                if let Some(mut child) = server.0.lock().ok().and_then(|mut c| c.take()) {
                    stop(&mut child);
                }
            }
        }
    });
}
