use std::{env, fs, io, path::PathBuf, process::Command};

const UNIT: &str = "sharkord-rpc-helper.service";

fn systemctl(args: &[&str]) -> io::Result<String> {
    let output = Command::new("systemctl")
        .arg("--user")
        .args(args)
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if output.status.success()
        || (args[0] == "is-enabled"
            && matches!(stdout.as_str(), "disabled" | "masked" | "not-found"))
    {
        return Ok(stdout);
    }
    Err(io::Error::other(format!(
        "systemctl --user {} failed: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr).trim()
    )))
}

fn unit_path() -> io::Result<PathBuf> {
    systemctl(&["show", "--property=Version"]).map_err(|error| {
        io::Error::other(format!(
            "On Linux, automatic setup at login is only supported with a running systemd user manager. {error}"
        ))
    })?;
    Ok(super::config_home()?.join("systemd/user").join(UNIT))
}

fn contents(path: &str) -> String {
    // Pass the path as one argument to env. ':' disables systemd variable expansion.
    let path = path
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!(
        r#"[Unit]
Description=Sharkord RPC Helper

[Service]
ExecStart=:env "{path}"

[Install]
WantedBy=default.target
"#
    )
}

pub(super) fn enable(path: &str) -> io::Result<()> {
    let unit = unit_path()?;
    super::write_entry(&unit, contents(path))?;
    systemctl(&["enable", UNIT])?;
    super::remove_entry(&super::entry()?)
}

pub(super) fn disable() -> io::Result<()> {
    let unit = unit_path()?;
    if unit.try_exists()? {
        systemctl(&["disable", UNIT])?;
        super::remove_entry(&unit)?;
        systemctl(&["daemon-reload"])?;
    }
    super::remove_entry(&super::entry()?)
}

pub(super) fn enabled() -> io::Result<bool> {
    let unit = unit_path()?;
    if super::entry()?.try_exists()? {
        println!("Legacy desktop entry found. Run --enable-autostart to switch to systemd.");
    }
    if !unit.try_exists()? || systemctl(&["is-enabled", UNIT])? != "enabled" {
        return Ok(false);
    }
    if fs::read_to_string(unit)? != contents(&env::current_exe()?.to_string_lossy()) {
        println!("Autostart entry differs. Run --enable-autostart to use this executable.");
    }
    Ok(true)
}
