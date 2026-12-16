//! `ghostcom` — a small CLI for trying GhostCOM by hand.
//!
//! Covers the driver's full surface: control operations, byte
//! passthrough (the default with no subcommand), signal watching, and
//! installing the driver from a local copy.
//!
//! Builds on every platform. Off Windows it runs and exits with a clear
//! message, because the driver is Windows-only today.

mod framing;

use std::process::ExitCode;

use clap::{Parser, Subcommand};
use ghostcom::{Control, Error, Port};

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
    #[arg(long, default_value_t = 0)]
    number: u32,

    /// Attach to an existing port by companion index instead of
    /// creating one.
    ///
    /// Note: this does not keep the port alive. The driver destroys a
    /// port when its companion handle closes, so the port goes away
    /// when this process exits either way.
    #[arg(long, value_name = "COMPANION_INDEX")]
    attach: Option<u32>,

    /// Receive only — never write stdin to the port.
    #[arg(long)]
    no_input: bool,

    /// How to render the port's output on stdout.
    ///
    /// `raw` is byte-for-byte passthrough and adds nothing. `framed`
    /// and `json` wrap the data so signal changes can share the same
    /// stream instead of needing a separate channel.
    #[arg(long, value_enum, default_value_t = framing::Format::Raw)]
    format: framing::Format,

    /// Report serial signal changes (baud, DTR/RTS, flow control).
    ///
    /// In `raw` mode these go to stderr, so stdout stays pure data. In
    /// `framed`/`json` they are records on stdout, and this flag is
    /// implied.
    #[arg(long)]
    signals: bool,

    /// Assert companion-side DTR at startup (appears as DSR+DCD on the
    /// COM side).
    #[arg(long)]
    dtr: bool,

    /// Assert companion-side RTS at startup (appears as CTS on the COM
    /// side).
    #[arg(long)]
    rts: bool,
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
    /// Install the kernel driver from a local copy.
    ///
    /// Requires an elevated (Administrator) prompt. Deliberately takes
    /// a path rather than downloading: a library that fetches a kernel
    /// driver over the network and installs it is a supply-chain
    /// surface worth being slow about, and today's builds are
    /// test-signed and would not load anyway.
    InstallDriver {
        /// Directory holding ghostcom.inf. Defaults to whatever
        /// `GHOSTCOM_DRIVER_PATH` or a source checkout provides.
        #[arg(long, value_name = "DIR")]
        from: Option<String>,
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
        Some(Command::InstallDriver { from }) => cmd_install_driver(from),
        None => cmd_passthrough(&cli),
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
    // Persistent: the port must outlive this command.
    let created = control.create_persistent_port(number)?;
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

/// Hand the driver package to pnputil.
///
/// No elevation is attempted: silently re-launching elevated from a CLI
/// is worse than telling the user what to run. pnputil reports access
/// denied clearly enough, so the failure path only adds the context it
/// lacks.
///
/// Takes a path rather than downloading. A tool that fetches a kernel
/// driver over the network and installs it is a supply-chain surface
/// worth being deliberate about, and today's builds are test-signed and
/// would not load anyway.
fn cmd_install_driver(from: Option<String>) -> Result<(), Error> {
    if !ghostcom::SUPPORTED {
        return Err(Error::UnsupportedPlatform);
    }

    let dir = from
        .or_else(|| std::env::var("GHOSTCOM_DRIVER_PATH").ok())
        .ok_or_else(|| {
            Error::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                concat!(
                    "no driver directory given.\n",
                    "Pass --from <dir>, or set GHOSTCOM_DRIVER_PATH, pointing at an\n",
                    "unpacked ghostcom-driver-<version>-<arch>.zip from the GitHub Release."
                ),
            ))
        })?;

    let inf = std::path::Path::new(&dir).join("ghostcom.inf");
    if !inf.is_file() {
        return Err(Error::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("no ghostcom.inf in {dir}"),
        )));
    }

    println!("Installing driver from {}", inf.display());
    println!("(requires an elevated prompt)
");

    let status = std::process::Command::new("pnputil")
        .args(["/add-driver", &inf.to_string_lossy(), "/install"])
        .status()
        .map_err(Error::Io)?;

    if status.success() {
        println!("
Driver installed. Check with: ghostcom status");
        return Ok(());
    }

    eprintln!(
        concat!(
            "
pnputil failed (exit {:?}).

",
            "Most likely:
",
            "  - not running as Administrator
",
            "  - the driver is test-signed and this machine lacks test signing:
",
            "      bcdedit /set testsigning on   (reboot required)"
        ),
        status.code()
    );
    Err(Error::Io(std::io::Error::other("pnputil failed")))
}

/// Byte-for-byte passthrough: stdin → port, port → stdout.
///
/// All status output goes to **stderr**, deliberately: stdout carries
/// nothing but port bytes, so `ghostcom > capture.bin` and
/// `producer | ghostcom | consumer` do the obvious thing.
fn cmd_passthrough(cli: &Cli) -> Result<(), Error> {
    if !ghostcom::SUPPORTED {
        return Err(Error::UnsupportedPlatform);
    }

    let (number, attach, no_input) = (cli.number, cli.attach, cli.no_input);
    let control = Control::open()?;

    // Attaching borrows someone else's port; creating makes one we are
    // responsible for tearing down.
    let (companion_index, port_number, owned) = match attach {
        Some(idx) => {
            let known = control
                .list_ports()?
                .into_iter()
                .find(|p| p.companion_index == idx);
            match known {
                Some(p) => (idx, p.port_number, false),
                None => {
                    return Err(Error::Io(std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        format!("no port with companion index {idx}; try `ghostcom list`"),
                    )))
                }
            }
        }
        None => {
            let created = control.create_port(number)?;
            (created.companion_index, created.port_number, true)
        }
    };

    let port = Port::open(companion_index, port_number)?;

    eprintln!(
        "ghostcom: {} COM{} (companion {})",
        if owned { "created" } else { "attached to" },
        port.port_number(),
        port.companion_index()
    );
    if cli.dtr || cli.rts {
        port.set_signals(cli.dtr, cli.rts)?;
        eprintln!(
            "ghostcom: asserted dtr={} rts={} (COM side sees DSR+DCD / CTS)",
            cli.dtr, cli.rts
        );
    }

    eprintln!("ghostcom: passthrough — stdin -> port, port -> stdout. Ctrl-C to stop.");

    let result = pump(&port, no_input, cli.format, cli.signals);

    // Teardown. Dropping `port` closes the companion handle, and the
    // driver destroys a port whose companion has closed — verified: a
    // port created by `ghostcom create` and merely attached to is gone
    // once the attaching process exits. So the explicit destroy below
    // is belt-and-braces for the port we created, and there is nothing
    // useful to do for an attached one.
    drop(port);

    if owned {
        match control.destroy_port(companion_index) {
            Ok(()) => eprintln!("ghostcom: destroyed COM{port_number}"),
            // Already reaped by the companion-close path — that is the
            // expected outcome, not a failure. Newer drivers make
            // destroy idempotent and return success here; older ones
            // report NOT_FOUND.
            Err(e) => eprintln!("ghostcom: COM{port_number} already released ({e})"),
        }
    } else {
        eprintln!(
            "ghostcom: detached from COM{port_number} \
             (the driver releases a port when its companion closes)"
        );
    }

    result
}

/// Run both directions until stdin ends or a side errors.
fn pump(
    port: &Port,
    no_input: bool,
    format: framing::Format,
    want_signals: bool,
) -> Result<(), Error> {
    use std::io::Read;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    // Non-raw formats carry signals inline, so asking for them is
    // implied. In raw mode they only appear if explicitly requested,
    // and then on stderr so stdout stays pure data.
    let signals_on_stdout = format != framing::Format::Raw;
    let watch_signals = want_signals || signals_on_stdout;

    // One sink behind one mutex: the reader and the signal watcher both
    // emit, and a record must not be interleaved with another.
    let sink = Arc::new(Mutex::new(framing::sink_for(format)));

    let mut reader = port.reader()?;

    // Shutdown is a flag plus repeated cancellation, not a single
    // cancel_io. A lone cancel races the reader: if it lands before the
    // thread has issued its first ReadFile there is nothing pending to
    // cancel, and the read that follows blocks forever on a quiet port.
    // (That hang is easy to hit — `printf x | ghostcom --attach N`
    // reaches EOF almost immediately.)
    let stop = Arc::new(AtomicBool::new(false));
    let reader_stop = Arc::clone(&stop);

    // Port -> stdout on its own thread.
    let reader_sink = Arc::clone(&sink);
    let pump_out = std::thread::spawn(move || -> std::io::Result<()> {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            if reader_stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            let n = match reader.read(&mut buf) {
                Ok(0) => return Ok(()), // EOF, or cancelled during shutdown
                Ok(n) => n,
                Err(e) => {
                    return Err(std::io::Error::other(e.to_string()));
                }
            };
            let mut out = reader_sink.lock().expect("sink poisoned");
            out.emit(framing::Record::Data(&buf[..n]))?;
        }
    });

    // Signal changes on a third thread, when wanted. This is an
    // inverted call: the driver holds the IOCTL until something moves.
    let signal_thread = if watch_signals {
        let mut watcher = port.watcher()?;
        let signal_sink = Arc::clone(&sink);
        let signal_stop = Arc::clone(&stop);
        Some(std::thread::spawn(move || -> std::io::Result<()> {
            loop {
                if signal_stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                match watcher.wait() {
                    Ok(None) => return Ok(()), // cancelled during shutdown
                    Ok(Some(state)) => {
                        if signals_on_stdout {
                            let mut out = signal_sink.lock().expect("sink poisoned");
                            out.emit(framing::Record::Signal(&state))?;
                        } else {
                            // raw mode + --signals: out-of-band on
                            // stderr, leaving stdout byte-exact.
                            eprintln!("ghostcom: signal {}", ghostcom::signals::summary(&state));
                        }
                    }
                    Err(e) => return Err(std::io::Error::other(e.to_string())),
                }
            }
        }))
    } else {
        None
    };

    // stdin -> port on this thread.
    let mut send_err = None;
    if !no_input {
        let mut writer = port.writer()?;
        let mut buf = vec![0u8; 64 * 1024];
        let stdin = std::io::stdin();
        loop {
            let n = match stdin.lock().read(&mut buf) {
                Ok(0) => break, // stdin closed
                Ok(n) => n,
                Err(e) => {
                    send_err = Some(Error::Io(e));
                    break;
                }
            };
            if let Err(e) = writer.write_all(&buf[..n]) {
                send_err = Some(e);
                break;
            }
        }

        // stdin is done, so the session is over. Signal the reader and
        // keep cancelling until it actually stops — whichever side wins
        // the race, one of these two mechanisms catches it.
        stop.store(true, Ordering::SeqCst);
        while !pump_out.is_finished()
            || signal_thread.as_ref().is_some_and(|t| !t.is_finished())
        {
            // Cancels every pending operation on the handle, so this
            // unblocks the reader and the signal wait together.
            port.cancel_io();
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    } else {
        // Receive-only. There is no stdin to end the session, so do NOT
        // signal a stop here: just wait on the reader, which runs until
        // the port goes away or the user interrupts. (Stopping at this
        // point would exit immediately and receive nothing.)
        eprintln!("ghostcom: --no-input, receive only — Ctrl-C to stop.");
    }

    match pump_out.join() {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!("ghostcom: read stopped: {e}"),
        Err(_) => eprintln!("ghostcom: reader thread panicked"),
    }

    if let Some(t) = signal_thread {
        match t.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!("ghostcom: signal watch stopped: {e}"),
            Err(_) => eprintln!("ghostcom: signal thread panicked"),
        }
    }

    match send_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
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
