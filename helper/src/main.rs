mod activity;
mod api;
mod autostart;
mod bridge;
mod config;
mod control;
mod detect;
mod detectable;
mod discord;
mod frame;
mod http;
mod ipc;
mod log;
#[cfg(target_os = "linux")]
mod proton;
mod relay;
mod worker;

use crate::api::Api;
use crate::config::Command;
use crate::control::Control;
use crate::discord::Discord;

fn main() {
    if let Err(message) = run() {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

#[tokio::main(flavor = "current_thread")]
async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let command = config::parse_args().unwrap_or_else(|error| {
        eprintln!("error: {error}\n\nTry 'sharkord-rpc-helper --help' for more information.");
        std::process::exit(2);
    });
    match command {
        Command::Help => {
            print!("{}", config::HELP);
            Ok(())
        }
        Command::Version => {
            println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Command::List => {
            for link in config::load()?.servers {
                println!("{}", link.server);
            }
            Ok(())
        }
        Command::DownloadBridge { force } => Ok(bridge::download(force).await?),
        Command::EnableAutostart => Ok(autostart::enable()?),
        Command::DisableAutostart => Ok(autostart::disable()?),
        Command::AutostartStatus => Ok(autostart::status()?),
        Command::Status => {
            println!("{}", Control::new()?.status()?);
            Ok(())
        }
        Command::Stop => {
            let control = Control::new()?;
            let _guard = control.command_lock()?;
            control.stop().await?;
            println!("Stopped");
            Ok(())
        }
        Command::StartBackground | Command::Restart => {
            let control = Control::new()?;
            let _guard = control.command_lock()?;
            if config::load()?.servers.is_empty() {
                return Err(
                    "no servers linked. Use --server <URL> --token <TOKEN> to link one.".into(),
                );
            }
            if matches!(command, Command::Restart) {
                control.stop().await?;
            }
            Ok(control.start().await?)
        }
        Command::Remove(server) => {
            let control = Control::new()?;
            let _guard = control.command_lock()?;
            let mut stored = config::load()?;
            config::remove(&mut stored.servers, &server)?;
            config::save(&stored)?;
            if control.stop().await? && !stored.servers.is_empty() {
                control.start().await?;
            }
            Ok(())
        }
        Command::SetBridge(enabled) => {
            let control = Control::new()?;
            let _guard = control.command_lock()?;
            let mut stored = config::load()?;
            if stored.bridge != enabled {
                stored.bridge = enabled;
                config::save(&stored)?;
                if control.stop().await? && !stored.servers.is_empty() {
                    control.start().await?;
                }
            }
            if enabled {
                eprintln!("Proton/Wine injection on. Experimental and unstable.");
            } else {
                eprintln!("Proton/Wine injection off");
            }
            Ok(())
        }
        Command::Start {
            upsert,
            bridge,
            clear_detectable_cache,
            verbose,
        } => {
            log::set_verbose(verbose);
            let control = Control::new()?;
            if upsert.is_some() || clear_detectable_cache {
                let _guard = control.command_lock()?;
                let mut stored = config::load()?;
                let previous = stored.clone();
                if clear_detectable_cache {
                    detectable::clear_cache()?;
                }
                if let Some(enabled) = bridge {
                    stored.bridge = enabled;
                }
                if let Some(link) = upsert {
                    config::upsert(&mut stored.servers, link);
                }
                if stored != previous {
                    config::save(&stored)?;
                }
                if (stored != previous || clear_detectable_cache) && control.stop().await? {
                    return Ok(control.start().await?);
                }
            }
            let Some(_instance) = control.acquire()? else {
                println!("Helper is already running.");
                return Ok(());
            };
            let stored = config::load()?;
            if stored.servers.is_empty() {
                return Err(
                    "no servers linked. Use --server <URL> --token <TOKEN> to link one.".into(),
                );
            }
            log::verbose(format!("sharkord-rpc-helper {}", env!("CARGO_PKG_VERSION")));
            for link in &stored.servers {
                log::verbose(&link.server);
            }
            let api = Api::new(&stored.servers)?;
            ipc::serve(api.clone(), Discord::new(api), &control, stored.bridge).await?;
            Ok(())
        }
    }
}
