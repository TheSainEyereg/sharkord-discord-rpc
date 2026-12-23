use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::config;

// The OS releases the lock even after a crash. Never delete or replace the lock file.
fn try_lock(path: &Path) -> io::Result<Option<File>> {
    let mut options = OpenOptions::new();
    options.create(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        match options.share_mode(0).open(path) {
            Ok(file) => Ok(Some(file)),
            Err(e) if e.raw_os_error() == Some(32) => Ok(None),
            Err(e) => Err(e),
        }
    }
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        unsafe extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }
        let file = options.open(path)?;
        // LOCK_EX | LOCK_NB. File::try_lock requires Rust 1.89.
        if unsafe { flock(file.as_raw_fd(), 2 | 4) } == 0 {
            return Ok(Some(file));
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::WouldBlock {
            Ok(None)
        } else {
            Err(error)
        }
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

    pub fn stop(&self) -> io::Result<bool> {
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
            thread::sleep(Duration::from_millis(50));
        }
        Ok(true)
    }

    pub fn start(&self) -> io::Result<()> {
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
            thread::sleep(Duration::from_millis(50));
        }
    }
}
