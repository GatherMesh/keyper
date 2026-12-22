use std::{
    fs,
    path::{Path, PathBuf},
};
fn assets(root: &Path, directory: &Path, entries: &mut Vec<String>) -> std::io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            assets(root, &path, entries)?;
        } else if entry.file_type()?.is_file() {
            let relative = path
                .strip_prefix(root)
                .expect("asset root")
                .to_string_lossy()
                .replace('\\', "/");
            entries.push(format!(
                "({:?}, include_bytes!({:?}) as &[u8]),",
                relative,
                path.to_string_lossy()
            ));
        }
    }
    Ok(())
}
fn main() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/rust");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut files = Vec::new();
    if root.join("index.html").is_file() {
        assets(&root, &root, &mut files).expect("read web assets");
    }
    files.sort();
    let output = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("assets.rs");
    fs::write(
        output,
        format!("static ASSETS: &[(&str, &[u8])] = &[{}];", files.join("\n")),
    )
    .expect("write asset list");
}
