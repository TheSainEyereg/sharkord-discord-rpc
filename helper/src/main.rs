mod activity;
mod api;
mod config;
mod discord;
mod frame;
mod ipc;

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
            for link in config::load()? {
                println!("{}", link.server);
            }
            Ok(())
        }
        Command::Remove(server) => {
            let mut servers = config::load()?;
            config::remove(&mut servers, &server)?;
            config::save(&servers)?;
            Ok(())
        }
        Command::Start { upsert } => {
            let mut servers = config::load()?;

            if let Some(link) = upsert {
                config::upsert(&mut servers, link);
                config::save(&servers)?;
            }

            if servers.is_empty() {
                return Err(format!("no servers linked\n{}", config::usage()));
            }

            eprintln!("sharkord-rpc-helper {}", env!("CARGO_PKG_VERSION"));
            for link in &servers {
                eprintln!("{}", link.server);
            }

            let api = Api::new(&servers);
            ipc::serve(api, Discord::new()).map_err(|error| format!("ipc server failed: {error}"))
        }
    }
}
