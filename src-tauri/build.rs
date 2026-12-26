use flate2::{write::GzEncoder, Compression};
use std::{env, fs, io::Write, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=openhack.bin");
    let data = fs::read("openhack.bin").expect("openhack.bin tidak ada");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("openhack.gz");
    let mut gz = GzEncoder::new(fs::File::create(out).unwrap(), Compression::best());
    gz.write_all(&data).unwrap();
    gz.finish().unwrap();
    tauri_build::build()
}
