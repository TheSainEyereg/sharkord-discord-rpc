use std::process::{Command, Output};

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_sharkord-rpc-helper"))
        .args(args)
        .env("SHARKORD_RPC_SERVER", "https://chat.example")
        .env_remove("SHARKORD_RPC_TOKEN")
        .output()
        .unwrap()
}

#[test]
fn help_and_version_work_without_a_valid_environment() {
    let help = run(&["--help"]);
    assert!(help.status.success());
    assert!(help.stderr.is_empty());
    assert_eq!(help.stdout, run(&["-h"]).stdout);
    let text = String::from_utf8(help.stdout).unwrap();
    assert!(text.contains("--autostart-enable"));
    assert!(text.contains("--autostart-disable"));
    assert!(text.contains("--autostart-status"));
    assert!(!text.contains("--enable-autostart"));
    assert!(!text.contains("--disable-autostart"));
    assert!(text.lines().all(|line| line.len() <= 80));

    let version = run(&["--version"]);
    assert!(version.status.success());
    assert!(version.stderr.is_empty());
    assert_eq!(version.stdout, run(&["-V"]).stdout);
    assert_eq!(
        String::from_utf8(version.stdout).unwrap().trim(),
        format!("sharkord-rpc-helper {}", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn invalid_options_print_a_short_diagnostic_to_stderr() {
    for args in [
        &["--unknown=private"][..],
        &["--stop", "--start"],
        &["--server", "https://chat.example", "--token", "--verbose"],
        &["--force"],
    ] {
        let output = run(args);
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(error.contains("--help"));
        assert!(!error.contains("private"));
        assert!(!error.contains("Usage:"));
    }
}
