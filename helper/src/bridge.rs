use std::fs;
use std::io::{Cursor, Read};
use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::config;

const RELEASE_URL: &str =
    "https://github.com/enderice2/rpc-bridge/releases/download/v1.4.1.4/bridge.zip";
const ZIP_SHA256: &str = "b314d0bed9cf0607d4110eed2f8e9a8b4247db019b7243999dcfb0bcb54737be";
const BRIDGE_NAME: &str = "bridge.exe";

pub fn download(force: bool) -> Result<(), String> {
    let path = config::bridge_path()?;

    if path.is_file() && !force {
        println!("{}", path.display());
        return Ok(());
    }

    let zip = fetch_zip()?;
    check_sha256(&zip, ZIP_SHA256)?;
    let exe = extract_bridge(&zip)?;
    write_bridge(&path, &exe)?;
    println!("{}", path.display());
    Ok(())
}

fn fetch_zip() -> Result<Vec<u8>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(60)))
        .build()
        .into();
    let mut response = agent
        .get(RELEASE_URL)
        .call()
        .map_err(|error| format!("cannot download rpc-bridge: {error}"))?;
    response
        .body_mut()
        .read_to_vec()
        .map_err(|error| format!("cannot read rpc-bridge download: {error}"))
}

fn check_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    let actual = format!("{:x}", Sha256::digest(bytes));

    if actual != expected {
        return Err("rpc-bridge download checksum mismatch".to_string());
    }

    Ok(())
}

fn extract_bridge(zip: &[u8]) -> Result<Vec<u8>, String> {
    let mut archive = ZipArchive::new(Cursor::new(zip))
        .map_err(|error| format!("invalid rpc-bridge zip: {error}"))?;
    let mut file = archive
        .by_name(BRIDGE_NAME)
        .map_err(|error| format!("rpc-bridge zip has no {BRIDGE_NAME}: {error}"))?;
    let mut exe = Vec::new();
    file.read_to_end(&mut exe)
        .map_err(|error| format!("cannot read {BRIDGE_NAME} from zip: {error}"))?;

    if exe.is_empty() {
        return Err(format!("{BRIDGE_NAME} in the zip is empty"));
    }

    Ok(exe)
}

fn write_bridge(path: &Path, exe: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|error| format!("cannot create {}: {error}", dir.display()))?;
        restrict_dir(dir)?;
    }

    let tmp = path.with_extension("exe.tmp");
    fs::write(&tmp, exe).map_err(|error| format!("cannot write {}: {error}", tmp.display()))?;
    restrict_file(&tmp)?;
    fs::rename(&tmp, path)
        .map_err(|error| format!("cannot replace {}: {error}", path.display()))?;
    restrict_file(path)?;
    Ok(())
}

fn restrict_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("cannot chmod {}: {error}", path.display()))?;
    }

    let _ = path;
    Ok(())
}

fn restrict_file(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("cannot chmod {}: {error}", path.display()))?;
    }

    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::FileOptions;
    use zip::ZipWriter;

    fn zip_with(name: &str, bytes: &[u8]) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(name, FileOptions::<()>::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn extracts_bridge_exe_from_zip() {
        let zip = zip_with("bridge.exe", b"MZ-test");
        assert_eq!(extract_bridge(&zip).unwrap(), b"MZ-test");
    }

    #[test]
    fn rejects_zip_without_bridge_exe() {
        let zip = zip_with("readme.txt", b"nope");
        assert!(extract_bridge(&zip).is_err());
    }

    #[test]
    fn rejects_wrong_checksum() {
        assert!(check_sha256(b"abc", ZIP_SHA256).is_err());
    }
}
