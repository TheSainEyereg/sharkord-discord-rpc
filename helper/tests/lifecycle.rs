#![cfg(unix)]

use std::fs;
use std::path::PathBuf;
use std::process::Command;

const HELPER: &str = env!("CARGO_BIN_EXE_sharkord-rpc-helper");

struct Profile(PathBuf);

impl Profile {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("rpc-{}-{name}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn command(&self, exe: &str) -> Command {
        let mut cmd = Command::new(exe);
        cmd.env("HOME", &self.0)
            .env("XDG_CONFIG_HOME", &self.0)
            .env("XDG_RUNTIME_DIR", &self.0)
            .env_remove("SHARKORD_RPC_SERVER")
            .env_remove("SHARKORD_RPC_ALLOW_OFFLINE")
            .env_remove("SHARKORD_RPC_TOKEN");
        #[cfg(target_os = "linux")]
        if self.0.join("systemctl").exists() {
            cmd.env("PATH", &self.0);
        }
        cmd
    }

    fn run(&self, args: &[&str]) -> String {
        let output = self.command(HELPER).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.command(HELPER).arg("--stop").output();
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn one_instance_restarts_only_for_changed_servers() {
    let profile = Profile::new("control");
    #[cfg(target_os = "macos")]
    let config = profile
        .0
        .join("Library/Application Support/sharkord-rpc-helper");
    #[cfg(not(target_os = "macos"))]
    let config = profile.0.join("sharkord-rpc-helper");
    fs::create_dir_all(&config).unwrap();
    fs::write(
        config.join("detectable.json"),
        r#"{"fetched_at":3999999999,"apps":[],"exclusions":{"executables":[],"patterns":[]}}"#,
    )
    .unwrap();
    assert_eq!(profile.run(&["--status"]).trim(), "Stopped");
    let first = profile.run(&["--start"]);
    assert!(first.contains("discord-ipc-0"));
    assert!(first.contains("Servers: 0"));
    assert!(profile.run(&[]).contains("already running"));
    assert!(profile.run(&["--start"]).contains("already running"));
    assert_eq!(first, profile.run(&["--status"]));
    assert!(!profile.0.join("discord-ipc-1").exists());

    let linked = profile.run(&["--server", "http://127.0.0.1:1", "--token", "first"]);
    assert!(linked.contains("Servers: 1"));
    assert!(!linked.contains("first"));

    let link = ["--server", "http://127.0.0.1:2", "--token", "second"];
    let second = profile.run(&link);
    assert!(second.contains("Servers: 2"));
    assert_ne!(linked.lines().next(), second.lines().next());
    profile.run(&link);
    assert_eq!(second, profile.run(&["--status"]));
    profile.run(&["--remove", link[1]]);
    assert!(profile.run(&["--status"]).contains("Servers: 1"));
    profile.run(&["--stop"]);
    assert_eq!(profile.run(&["--status"]).trim(), "Stopped");
    assert!(!profile.0.join("discord-ipc-0").exists());
    profile.run(&["--restart"]);
    profile.run(&["--remove", "http://127.0.0.1:1"]);
    let relay = profile.run(&["--status"]);
    assert!(relay.contains("Servers: 0"));
    assert!(relay.contains("discord-ipc-0"));
    assert!(profile.run(&["--restart"]).contains("Servers: 0"));
}

#[test]
fn pairing_command_starts_an_unlinked_helper_without_printing_the_code() {
    let profile = Profile::new("pairing");
    #[cfg(target_os = "macos")]
    let config = profile
        .0
        .join("Library/Application Support/sharkord-rpc-helper");
    #[cfg(not(target_os = "macos"))]
    let config = profile.0.join("sharkord-rpc-helper");
    fs::create_dir_all(&config).unwrap();
    fs::write(
        config.join("detectable.json"),
        r#"{"fetched_at":3999999999,"apps":[],"exclusions":{"executables":[],"patterns":[]}}"#,
    )
    .unwrap();
    let authorize = |code: &str| {
        let output = profile.run(&["--pairing-code", code]);
        assert!(output.contains("Waiting for Sharkord to finish pairing"));
        assert!(!output.contains(code));
        let pairing = fs::read_to_string(config.join("local-pairing.json")).unwrap();
        assert!(pairing.contains(code));
    };

    authorize("ABCD-2345");
    let status = profile.run(&["--status"]);
    assert!(status.contains("Servers: 0"));
    authorize("JKLM-6789");
    assert_eq!(status, profile.run(&["--status"]));
}

#[cfg(target_os = "linux")]
fn mock_systemctl(profile: &Profile) {
    use std::os::unix::fs::PermissionsExt;
    let script = profile.0.join("systemctl");
    fs::write(
        &script,
        r#"#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$*" in
    "--user show --property=Version") echo Version=256 ;;
    "--user enable sharkord-rpc-helper.service")
        if [ -f "$HOME/fail" ]; then echo "enable failed" >&2; exit 1; fi
        echo enabled > "$HOME/state" ;;
    "--user disable sharkord-rpc-helper.service") echo disabled > "$HOME/state" ;;
    "--user is-enabled sharkord-rpc-helper.service")
        read -r state < "$HOME/state"
        echo "$state"
        [ "$state" = enabled ] ;;
    "--user daemon-reload") ;;
    *) exit 2 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(script, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn autostart_requires_systemd_without_falling_back_to_xdg() {
    let profile = Profile::new("no-systemd");
    for action in [
        "--enable-autostart",
        "--disable-autostart",
        "--autostart-status",
    ] {
        let output = profile
            .command(HELPER)
            .env("PATH", &profile.0)
            .arg(action)
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("systemd user manager"));
    }
    assert!(!profile.0.join("systemd").exists());
    assert!(!profile.0.join("autostart").exists());
}

#[cfg(target_os = "linux")]
#[test]
fn migrate_desktop_entry_only_after_systemd_enables_the_unit() {
    let profile = Profile::new("migrate");
    mock_systemctl(&profile);
    let desktop = profile.0.join("autostart/sharkord-rpc-helper.desktop");
    fs::create_dir_all(desktop.parent().unwrap()).unwrap();
    fs::write(&desktop, "[Desktop Entry]").unwrap();
    fs::write(profile.0.join("fail"), "").unwrap();
    let output = profile
        .command(HELPER)
        .arg("--enable-autostart")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("enable failed"));
    assert!(desktop.exists());
    fs::remove_file(profile.0.join("fail")).unwrap();
    profile.run(&["--enable-autostart"]);
    assert!(!desktop.exists());
    fs::write(profile.0.join("state"), "disabled\n").unwrap();
    assert!(profile.run(&["--autostart-status"]).contains("disabled"));
}

#[test]
fn autostart_follows_the_moved_binary_and_survives_stop() {
    let profile = Profile::new("login");
    #[cfg(target_os = "linux")]
    mock_systemctl(&profile);
    let moved = profile.0.join("New 100% & portable");
    fs::copy(HELPER, &moved).unwrap();
    profile.run(&["--enable-autostart"]);
    profile.run(&["--stop"]);
    assert!(profile.run(&["--autostart-status"]).contains("enabled"));
    assert!(profile
        .command(moved.to_str().unwrap())
        .arg("--enable-autostart")
        .status()
        .unwrap()
        .success());
    #[cfg(target_os = "macos")]
    let dir = profile.0.join("Library/LaunchAgents");
    #[cfg(target_os = "linux")]
    let dir = profile.0.join("systemd/user");
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let dir = profile.0.join("autostart");
    let files: Vec<_> = fs::read_dir(dir).unwrap().collect();
    assert_eq!(files.len(), 1);
    let entry = files[0].as_ref().unwrap().path();
    let text = fs::read_to_string(&entry).unwrap();
    assert!(text.contains("portable"));
    #[cfg(not(target_os = "macos"))]
    assert!(text.contains("100%% & portable"));
    #[cfg(target_os = "macos")]
    assert!(text.contains("100% &amp; portable"));
    assert!(!text.contains("--token"));
    profile.run(&["--disable-autostart"]);
    profile.run(&["--disable-autostart"]);
    assert!(!entry.exists());
    #[cfg(target_os = "linux")]
    {
        assert!(entry.ends_with("sharkord-rpc-helper.service"));
        assert!(text.contains("WantedBy=default.target"));
        assert!(!text.contains("--start"));
        let calls = fs::read_to_string(profile.0.join("calls")).unwrap();
        assert!(calls.contains("--user disable sharkord-rpc-helper.service"));
        assert!(calls.contains("--user daemon-reload"));
        assert!(profile.run(&["--autostart-status"]).contains("disabled"));
    }
}
