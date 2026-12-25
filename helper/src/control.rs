use std::fs::{self, File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::time::{Duration, Instant};
use tokio::time::sleep;

use crate::config;

// The OS releases the lock even after a crash. Never delete or replace the lock file.
fn try_lock(path: &Path) -> io::Result<Option<File>> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path);
    // Older Windows helpers deny sharing before we can try the file lock.
    #[cfg(windows)]
    if matches!(&file, Err(error) if error.raw_os_error() == Some(32)) {
        return Ok(None);
    }
    let file = file?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

pub struct Control {
    dir: PathBuf,
}

impl Control {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            dir: config::private_dir()?,
        })
    }

    pub fn command_lock(&self) -> io::Result<File> {
        try_lock(&self.dir.join("command.lock"))?
            .ok_or_else(|| io::Error::other("another helper command is in progress"))
    }

    pub fn acquire(&self) -> io::Result<Option<File>> {
        try_lock(&self.dir.join("helper.lock"))
    }

    pub fn running(&self) -> io::Result<bool> {
        Ok(self.acquire()?.is_none())
    }

    fn status_path(&self) -> PathBuf {
        self.dir.join("helper.status")
    }

    pub fn status(&self) -> io::Result<String> {
        if !self.running()? {
            return Ok("Stopped".into());
        }
        match fs::read_to_string(self.status_path()) {
            Ok(status) => Ok(status),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok("Starting or stopping".into()),
            Err(e) => Err(e),
        }
    }

    pub fn ready(&self, slot: u8, servers: usize) -> io::Result<()> {
        let path = self.status_path();
        let tmp = path.with_extension("tmp");
        fs::write(
            &tmp,
            format!(
                "Running (PID {})\nServers: {servers}\nIPC: discord-ipc-{slot}",
                process::id()
            ),
        )?;
        fs::rename(tmp, path)
    }

    // Removing the readiness file requests a graceful stop. Never signal a PID from disk.
    pub fn stopping(&self) -> io::Result<bool> {
        Ok(!self.status_path().try_exists()?)
    }

    pub async fn stop(&self) -> io::Result<bool> {
        if !self.running()? {
            return Ok(false);
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        while self.running()? {
            match fs::remove_file(self.status_path()) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "helper did not stop",
                ));
            }
            sleep(Duration::from_millis(50)).await;
        }
        Ok(true)
    }

    pub async fn start(&self) -> io::Result<()> {
        if self.running()? {
            println!("Helper is already running.");
            return Ok(());
        }
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.env_remove("SHARKORD_RPC_SERVER")
            .env_remove("SHARKORD_RPC_TOKEN")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(exit) = child.try_wait()? {
                return Err(io::Error::other(format!(
                    "helper exited ({exit}); run without arguments for details"
                )));
            }
            // Reading the ready file avoids competing with the child for its startup lock.
            if let Ok(status) = fs::read_to_string(self.status_path()) {
                if status.starts_with(&format!("Running (PID {})", child.id())) {
                    println!("{status}");
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "helper startup not confirmed",
                ));
            }
            sleep(Duration::from_millis(50)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn recognizes_an_older_windows_helper() {
        use std::os::windows::fs::OpenOptionsExt;
        let path = std::env::temp_dir().join(format!("sharkord-legacy-lock-{}", process::id()));
        let old = File::options()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        assert!(try_lock(&path).unwrap().is_none());
        drop(old);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn instance_lock_is_exclusive_until_the_file_is_dropped() {
        let path = std::env::temp_dir().join(format!("sharkord-lock-{}", process::id()));
        let first = try_lock(&path).unwrap().unwrap();
        assert!(try_lock(&path).unwrap().is_none());
        drop(first);
        assert!(try_lock(&path).unwrap().is_some());
        fs::remove_file(path).unwrap();
    }
}
