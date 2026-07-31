//! `ghostcom` — a small CLI for trying GhostCOM by hand.
//!
//! Phase 1 of `plans/rust-cli.md`: control-device operations. The
//! default byte-passthrough mode and the framed/signal modes land in
//! later phases; `Passthrough` below is wired up but reports that it is
//! not implemented yet rather than pretending.
//!
//! Builds on every platform. Off Windows it runs and exits with a clear
//! message, because the driver is Windows-only today.

use std::process::ExitCode;

use clap::{Parser, Subcommand};
use ghostcom::{Control, Error};

#[derive(Parser)]
#[command(
    name = "ghostcom",
    about = "Create and inspect virtual COM ports (GhostCOM)",
    version,
    // With no subcommand we fall into passthrough, which is the point
    // of the tool — see `plans/rust-cli.md`.
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    /// Port number to create for passthrough. 0 auto-assigns.
    #[arg(long, default_value_t = 0, global = true)]
    number: u32,
}

#[derive(Subcommand)]
enum Command {
    /// Report whether the driver is installed and reachable.
    Status,
    /// Print the driver and protocol version.
    Version,
    /// List active virtual ports.
    List,
    /// Create a virtual COM port and exit.
    Create {
        /// COM port number to request. 0 auto-assigns the lowest free.
        #[arg(long, default_value_t = 0)]
        number: u32,
    },
    /// Destroy a virtual COM port by its companion index.
    Destroy {
        /// Companion index, as shown by `ghostcom list`.
        companion_index: u32,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();

    let result = match cli.command {
        Some(Command::Status) => cmd_status(),
        Some(Command::Version) => cmd_version(),
        Some(Command::List) => cmd_list(),
        Some(Command::Create { number }) => cmd_create(number),
        Some(Command::Destroy { companion_index }) => cmd_destroy(companion_index),
        None => cmd_passthrough(cli.number),
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("ghostcom: {err}");
            // An unsupported platform is a fact about the build, not a
            // failure to do something that should have worked — give it
            // its own code so scripts can tell them apart.
            match err {
                Error::UnsupportedPlatform => ExitCode::from(3),
                Error::DeviceOpen { .. } => ExitCode::from(2),
                _ => ExitCode::FAILURE,
            }
        }
    }
}

// ── commands ──────────────────────────────────────────────────

fn cmd_status() -> Result<(), Error> {
    println!("backend:   {}", ghostcom::BACKEND);
    println!("supported: {}", ghostcom::SUPPORTED);

    if !ghostcom::SUPPORTED {
        return Err(Error::UnsupportedPlatform);
    }

    match Control::open() {
        Ok(control) => {
            println!("driver:    reachable");
            let v = control.version()?;
            print_version(&v);
            let ports = control.list_ports()?;
            println!("ports:     {}", ports.len());
            Ok(())
        }
        Err(e) => {
            println!("driver:    NOT reachable");
            Err(e)
        }
    }
}

fn cmd_version() -> Result<(), Error> {
    let control = Control::open()?;
    print_version(&control.version()?);
    Ok(())
}

fn cmd_list() -> Result<(), Error> {
    let control = Control::open()?;
    let ports = control.list_ports()?;

    if ports.is_empty() {
        println!("No virtual ports.");
        return Ok(());
    }

    // Column widths match the row format below.
    println!("PORT     COMPANION  COM-OPEN  COMPANION-OPEN");
    for p in &ports {
        println!(
            "COM{:<5} {:<10} {:<9} {}",
            p.port_number,
            p.companion_index,
            yes_no(p.com_side_open),
            yes_no(p.companion_side_open)
        );
    }
    Ok(())
}

fn cmd_create(number: u32) -> Result<(), Error> {
    let control = Control::open()?;
    let created = control.create_port(number)?;
    println!(
        "Created COM{} (companion index {})",
        created.port_number, created.companion_index
    );
    println!(
        "Destroy it with:  ghostcom destroy {}",
        created.companion_index
    );
    Ok(())
}

fn cmd_destroy(companion_index: u32) -> Result<(), Error> {
    let control = Control::open()?;
    control.destroy_port(companion_index)?;
    println!("Destroyed companion index {companion_index}");
    Ok(())
}

fn cmd_passthrough(_number: u32) -> Result<(), Error> {
    if !ghostcom::SUPPORTED {
        return Err(Error::UnsupportedPlatform);
    }
    eprintln!(
        "ghostcom: byte passthrough is not implemented yet (phase 2 of \
         plans/rust-cli.md).\n\
         Available today: status, version, list, create, destroy.\n\
         Run `ghostcom --help` for details."
    );
    Err(Error::Io(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "passthrough not implemented",
    )))
}

// ── helpers ───────────────────────────────────────────────────

fn print_version(v: &ghostcom::wire::GcomVersionInfo) {
    println!("driver:    {}.{}.{}", v.major, v.minor, v.patch);
    println!(
        "protocol:  {}.{} (this build expects {}.x)",
        v.protocol_major,
        v.protocol_minor,
        ghostcom::wire::GCOM_PROTOCOL_VERSION_MAJOR
    );
}

fn yes_no(v: u32) -> &'static str {
    if v != 0 {
        "yes"
    } else {
        "no"
    }
}
