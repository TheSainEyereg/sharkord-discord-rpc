mod activity;
mod api;
mod bridge;
mod config;
mod detect;
mod detectable;
mod discord;
mod frame;
mod ipc;
mod log;
#[cfg(target_os = "linux")]
mod proton;
mod relay;

use crate::api::Api;
use crate::config::Command;
use crate::discord::Discord;

fn main() {
    if let Err(message) = run() {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    match config::parse_args()? {
        Command::Help => {
            println!("{}", config::usage());
            Ok(())
        }
        Command::List => {
            for link in config::load()?.servers {
                println!("{}", link.server);
            }
            Ok(())
        }
        Command::Remove(server) => {
            let mut stored = config::load()?;
            config::remove(&mut stored.servers, &server)?;
            config::save(&stored)?;
            Ok(())
        }
        Command::DownloadBridge { force } => crate::bridge::download(force),
        Command::SetBridge(enabled) => {
            let mut stored = config::load()?;
            stored.bridge = enabled;
            config::save(&stored)?;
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
            crate::log::set_verbose(verbose);
            let mut stored = config::load()?;

            if clear_detectable_cache {
                detectable::clear_cache()?;
            }

            if let Some(enabled) = bridge {
                stored.bridge = enabled;
            }

            if let Some(link) = upsert.clone() {
                config::upsert(&mut stored.servers, link);
            }

            if upsert.is_some() || bridge.is_some() {
                config::save(&stored)?;
            }

            if stored.servers.is_empty() {
                return Err(format!("no servers linked\n{}", config::usage()));
            }

            crate::log::verbose(format!("sharkord-rpc-helper {}", env!("CARGO_PKG_VERSION")));
            for link in &stored.servers {
                crate::log::verbose(&link.server);
            }

            let api = Api::new(&stored.servers);
            #[cfg(target_os = "linux")]
            proton::start(stored.bridge);
            ipc::serve(api.clone(), Discord::new(api))
                .map_err(|error| format!("ipc server failed: {error}"))
        }
    }
}
