use std::{env, io};

#[cfg(unix)]
use std::{fs, path::PathBuf};

#[cfg(target_os = "linux")]
mod systemd;

pub fn enable() -> io::Result<()> {
    let exe = env::current_exe()?;
    let path = exe
        .to_str()
        .ok_or_else(|| io::Error::other("invalid executable path"))?;
    if path.chars().any(char::is_control) {
        return Err(io::Error::other(
            "unsupported control character in executable path",
        ));
    }

    #[cfg(target_os = "linux")]
    systemd::enable(path)?;
    #[cfg(all(unix, not(target_os = "linux")))]
    write_entry(&entry()?, contents(path))?;
    #[cfg(windows)]
    windows::register(path)?;

    println!("Autostart enabled for {path}");
    Ok(())
}

pub fn disable() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    systemd::disable()?;
    #[cfg(all(unix, not(target_os = "linux")))]
    remove_entry(&entry()?)?;
    #[cfg(windows)]
    windows::remove()?;
    println!("Autostart disabled");
    Ok(())
}

pub fn status() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    let enabled = systemd::enabled()?;
    #[cfg(all(unix, not(target_os = "linux")))]
    let enabled = match fs::read_to_string(entry()?) {
        Ok(text) => {
            if text != contents(&env::current_exe()?.to_string_lossy()) {
                println!("Autostart entry differs. Run --autostart-enable to use this executable.");
                return Ok(());
            }
            true
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(e),
    };
    #[cfg(windows)]
    let enabled = windows::registered()?;
    println!(
        "Autostart: {}",
        if enabled { "enabled" } else { "disabled" }
    );
    Ok(())
}

#[cfg(unix)]
fn write_entry(file: &std::path::Path, text: String) -> io::Result<()> {
    fs::create_dir_all(file.parent().unwrap())?;
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, text)?;
    fs::rename(tmp, file)
}

#[cfg(unix)]
fn remove_entry(file: &std::path::Path) -> io::Result<()> {
    match fs::remove_file(file) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(unix)]
fn home() -> io::Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("HOME is not set"))
}

#[cfg(target_os = "macos")]
fn entry() -> io::Result<PathBuf> {
    Ok(home()?.join("Library/LaunchAgents/com.github.thesaineyereg.sharkord-rpc-helper.plist"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn config_home() -> io::Result<PathBuf> {
    match env::var_os("XDG_CONFIG_HOME").map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => Ok(dir),
        _ => Ok(home()?.join(".config")),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn entry() -> io::Result<PathBuf> {
    Ok(config_home()?.join("autostart/sharkord-rpc-helper.desktop"))
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn contents(path: &str) -> String {
    // Desktop entries unescape the value before parsing the quoted Exec argument.
    let mut quoted = String::new();
    for c in path.chars() {
        match c {
            '\\' => quoted.push_str(r"\\\\"),
            '"' | '$' | '`' => {
                quoted.push_str(r"\\");
                quoted.push(c);
            }
            '%' => quoted.push_str("%%"),
            _ => quoted.push(c),
        }
    }
    // GLib checks the executable path before expanding %% to a literal percent.
    let prefix = if path.contains('%') {
        "/usr/bin/env "
    } else {
        ""
    };
    format!("[Desktop Entry]\nType=Application\nName=Sharkord RPC Helper\nExec={prefix}\"{quoted}\"\nTerminal=false\n")
}

#[cfg(target_os = "macos")]
fn contents(path: &str) -> String {
    let path = path
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.github.thesaineyereg.sharkord-rpc-helper</string>
  <key>ProgramArguments</key><array><string>{path}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
"#
    )
}

#[cfg(windows)]
mod windows {
    use std::{io, process::Command};

    const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

    fn reg(action: &str) -> Command {
        let mut cmd = Command::new("reg.exe");
        cmd.args([action, RUN, "/v", "Sharkord RPC Helper"]);
        cmd
    }

    pub fn registered() -> io::Result<bool> {
        Ok(reg("query").output()?.status.success())
    }

    pub fn register(path: &str) -> io::Result<()> {
        let command = format!("\"{path}\" --start");
        if command.encode_utf16().count() > 260 {
            return Err(io::Error::other("path too long for Windows autostart"));
        }
        let result = reg("add")
            .args(["/t", "REG_SZ", "/d", &command, "/f"])
            .output()?;
        if !result.status.success() {
            return Err(io::Error::other("cannot register Windows autostart"));
        }
        Ok(())
    }

    pub fn remove() -> io::Result<()> {
        if registered()? && !reg("delete").arg("/f").output()?.status.success() {
            return Err(io::Error::other("cannot remove Windows autostart"));
        }
        Ok(())
    }
}
