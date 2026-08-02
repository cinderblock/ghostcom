import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

import {
  nativeCreatePort,
  nativeDestroyPort,
  nativeIsDriverAvailable,
  nativeListPorts,
} from "./control.js";
import { DRIVER_NOT_INSTALLED_HELP } from "./driver-path.js";
import { decodeSignalState, type RawSignalState } from "./signals.js";
import { VirtualPortStream, type NativeStreamBinding } from "./stream.js";
import {
  SerialError,
  SerialEvent,
  SignalChanged,
  type CompanionSignals,
  type CreatePortOptions,
  type DropPolicy,
  type InjectableErrors,
  type SignalState,
  type VirtualPortEventMap,
} from "./types.js";

/**
 * Native port binding — returned by the addon when opening a
 * companion device. Contains the stream and signal interfaces.
 */
export interface NativePortBinding {
  /** Create a stream binding for this port's companion device. */
  createStream(): NativeStreamBinding;

  /**
   * Register a callback for signal change notifications.
   * Called from a dedicated thread via ThreadsafeFunction.
   */
  onSignalChange(callback: (raw: RawSignalState) => void): void;

  /** Get the current signal state snapshot. */
  getSignals(): RawSignalState;

  /** Set companion-side output signals (DTR, RTS). */
  setSignals(dtr: boolean, rts: boolean): void;

  /**
   * Inject RX error flags that the COM-side app will observe on its
   * next `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`, and
   * optionally fire `SERIAL_EV_*` events via `WaitCommEvent`.
   */
  injectRxErrors(errorMask: number, fireEventMask: number): void;

  /**
   * Cap bytes queued for the COM side. 0 disables.
   */
  setDropPolicy(maxRxQueued: number): void;

  /** Shut down the signal notification thread. */
  shutdownSignals(): void;

  /** Close the companion device handle. */
  close(): void;
}

/**
 * A virtual COM port backed by the GhostCOM kernel driver.
 *
 * This class represents a single virtual serial port that appears as
 * a real COM port to the rest of the system. External applications
 * (terminal emulators, firmware tools, etc.) can open and use it as
 * if it were a physical serial device.
 *
 * Data flows through the {@link stream} property — a high-performance
 * native {@link Duplex} stream. The byte stream is completely agnostic
 * to serial line configuration (baud rate, parity, etc.); all bytes
 * flow at native speed regardless of what the external application
 * configured.
 *
 * Serial control signals are observable via the `"signal"` event.
 * You can also set output signals with {@link setSignals}.
 *
 * @example
 * ```ts
 * import { createPort, SignalChanged } from "ghostcom";
 *
 * const port = await createPort({ portNumber: 10 });
 * console.log(`Created ${port.portName}`);
 *
 * port.on("com-open", () => {
 *   console.log("External app connected");
 *   port.setSignals({ dtr: true, rts: true });
 * });
 *
 * port.on("signal", (state) => {
 *   if (state.changedMask & SignalChanged.BAUD) {
 *     console.log(`Baud rate: ${state.baudRate}`);
 *   }
 * });
 *
 * // Echo all received data back
 * port.stream.pipe(port.stream);
 *
 * // Cleanup
 * process.on("SIGINT", async () => {
 *   await port.destroy();
 * });
 * ```
 */
export class VirtualPort extends EventEmitter<VirtualPortEventMap> {
  /** The COM port name (e.g., "COM10"). */
  readonly portName: string;

  /** The COM port number (e.g., 10). */
  readonly portNumber: number;

  /** The duplex byte stream connected to this virtual port. */
  readonly stream: VirtualPortStream;

  readonly #companionIndex: number;
  readonly #native: NativePortBinding;

  #signalState: SignalState | undefined;
  #destroyed = false;

  /** @internal — use {@link createPort} instead. */
  constructor(
    portNumber: number,
    companionIndex: number,
    native: NativePortBinding,
  ) {
    super();

    this.portNumber = portNumber;
    this.portName = `COM${portNumber}`;
    this.#companionIndex = companionIndex;
    this.#native = native;

    // Create the native duplex stream binding
    const streamBinding = native.createStream();
    this.stream = new VirtualPortStream(streamBinding);

    // Forward stream errors
    this.stream.on("error", (err) => {
      this.emit("error", err);
    });

    // Start the signal notification thread
    native.onSignalChange((raw: RawSignalState) => {
      const state = decodeSignalState(raw);
      this.#signalState = state;

      // Emit the general signal event
      this.emit("signal", state);

      // Emit convenience events for open/close
      if (state.changedMask & SignalChanged.COM_OPEN) {
        this.emit("com-open");
      }
      if (state.changedMask & SignalChanged.COM_CLOSE) {
        this.emit("com-close");
      }
    });

    // Eagerly load the initial signal state
    try {
      this.#signalState = decodeSignalState(native.getSignals());
    } catch {
      // Driver may not have a COM-side connection yet; that's fine.
    }
  }

  /**
   * The current signal state snapshot, or `undefined` if no state
   * has been received yet.
   */
  get signals(): Readonly<SignalState> | undefined {
    return this.#signalState;
  }

  /**
   * Whether an external application currently has the COM port open.
   * This is derived from the last signal state update.
   */
  get isComOpen(): boolean {
    return this.#signalState?.dtr === true;
  }

  /**
   * Whether this port has been destroyed.
   */
  get destroyed(): boolean {
    return this.#destroyed;
  }

  /**
   * Set modem output signals visible to the COM-side application.
   *
   * Through null-modem crossover:
   * - `dtr: true` → COM side sees DSR + DCD asserted
   * - `rts: true` → COM side sees CTS asserted
   *
   * @param signals - Which signals to assert or clear.
   */
  setSignals(signals: CompanionSignals): void {
    if (this.#destroyed) {
      throw new Error("Port has been destroyed");
    }

    this.#native.setSignals(
      signals.dtr ?? this.#signalState?.dtr ?? false,
      signals.rts ?? this.#signalState?.rts ?? false,
    );
  }

  /**
   * Inject serial error conditions that the COM-side application
   * will observe on its next `ClearCommError` call.
   *
   * Each flag sets a corresponding bit in `COMSTAT.Errors`:
   *   - `framing`    → `CE_FRAME`
   *   - `parity`     → `CE_RXPARITY`
   *   - `overrun`    → `CE_OVERRUN`
   *   - `rxOverflow` → `CE_RXOVER`
   *   - `break`      → `CE_BREAK` (also fires `EV_BREAK`)
   *
   * By default the injection also fires `EV_ERR` via `WaitCommEvent`
   * so apps waiting for error events wake up immediately. Set
   * `fireEvent: false` to silently latch without waking.
   *
   * Error bits are latched (OR-ed into a pending set) until the app
   * reads them — matching real hardware LSR semantics.
   *
   * Emulating hardware without buggy hardware, perfect for testing
   * application-level error-handling paths.
   */
  injectErrors(errors: InjectableErrors): void {
    if (this.#destroyed) {
      throw new Error("Port has been destroyed");
    }

    let errorMask = 0;
    if (errors.framing)    errorMask |= SerialError.FRAMING;
    if (errors.parity)     errorMask |= SerialError.PARITY;
    if (errors.overrun)    errorMask |= SerialError.OVERRUN;
    if (errors.rxOverflow) errorMask |= SerialError.QUEUEOVERRUN;
    if (errors.break)      errorMask |= SerialError.BREAK;

    if (errorMask === 0) return; // nothing to inject

    const fireEvent = errors.fireEvent ?? true;
    let fireEventMask = 0;
    if (fireEvent) {
      fireEventMask |= SerialEvent.ERR;
      if (errors.break) fireEventMask |= SerialEvent.BREAK;
    }

    this.#native.injectRxErrors(errorMask, fireEventMask);
  }

  /**
   * Lower-level variant of {@link injectErrors} that takes raw
   * `SERIAL_ERROR_*` and `SERIAL_EV_*` bitmasks. Use the
   * {@link SerialError} and {@link SerialEvent} constant groups.
   */
  injectRawErrors(errorMask: number, fireEventMask = 0): void {
    if (this.#destroyed) {
      throw new Error("Port has been destroyed");
    }
    this.#native.injectRxErrors(errorMask, fireEventMask);
  }

  /**
   * Cap the bytes queued for the COM side. Writes past the cap are
   * silently dropped from the writer's side but set `CE_RXOVER` +
   * fire `EV_ERR` for the reader — emulating a slow receiver that
   * can't keep up with inbound data.
   *
   * Pass `{ maxRxQueued: 0 }` to disable the cap and restore default
   * blocking-backpressure behavior.
   */
  setDropPolicy(policy: DropPolicy): void {
    if (this.#destroyed) {
      throw new Error("Port has been destroyed");
    }
    this.#native.setDropPolicy(policy.maxRxQueued);
  }

  /**
   * Destroy this virtual port.
   *
   * This closes the companion device, tears down the COM port in the
   * driver, and removes it from the system. Any external application
   * that had the port open will see it disappear.
   *
   * After calling this method, the port is no longer usable.
   */
  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    this.#destroyed = true;

    // Shut down the stream (cancels pending I/O)
    this.stream.destroy();

    // Stop signal notifications
    this.#native.shutdownSignals();

    // Close the companion device
    this.#native.close();

    // Tell the driver to remove the virtual port
    try {
      nativeDestroyPort(this.#companionIndex);
    } catch {
      // If the driver already removed it, that's fine.
    }

    this.removeAllListeners();
  }
}

/**
 * Create a new virtual COM port.
 *
 * The port appears immediately in Device Manager and is available for
 * any application to open. Returns a {@link VirtualPort} with a
 * high-performance duplex stream and control signal event emitter.
 *
 * @param options - Optional configuration for the new port.
 * @returns The newly created virtual port.
 *
 * @throws If the gcom driver is not installed.
 * @throws If the requested port number is already in use.
 *
 * @example
 * ```ts
 * const port = await createPort({ portNumber: 10 });
 * console.log(port.portName); // "COM10"
 *
 * port.stream.on("data", (chunk) => {
 *   console.log("Received:", chunk);
 * });
 *
 * port.stream.write(Buffer.from("Hello from GhostCOM!\r\n"));
 * ```
 */
/**
 * Win32 HRESULT for ERROR_ALREADY_EXISTS, returned by the driver's
 * IOCTL_GCOM_CREATE_PORT when the requested COM port number is
 * already registered (either actively held or zombied).
 */
const HRESULT_ALREADY_EXISTS = "0x800700B7";

/**
 * Attempt to auto-heal a port-number collision by destroying a zombie
 * at the requested number, if one exists. Returns `true` if a zombie
 * was found and destroyed — the caller should retry creation.
 *
 * Only destroys ports where `companionSideOpen === false`. A port with
 * an open companion belongs to a live process and will never be
 * disturbed, even if the COM side is momentarily closed.
 */
function tryHealZombie(portNumber: number): boolean {
  let ports;
  try {
    ports = nativeListPorts();
  } catch {
    return false;
  }

  const stale = ports.find(
    (p) => p.portNumber === portNumber && !p.companionSideOpen,
  );
  if (!stale) return false;

  try {
    nativeDestroyPort(stale.companionIndex);
    // eslint-disable-next-line no-console
    console.warn(
      `[ghostcom] healed zombie COM${portNumber} (companion=${stale.companionIndex}) left by a crashed process`,
    );
    return true;
  } catch {
    return false;
  }
}

export async function createPort(
  options?: CreatePortOptions,
): Promise<VirtualPort> {
  const requestedPort = options?.portNumber ?? 0;
  const healZombies = options?.healZombies ?? true;

  // Fail with something actionable before touching the driver. Without
  // this the native layer surfaces the raw Win32 text ("The system
  // cannot find the file specified"), which gives no hint that a
  // separate kernel driver has to be installed — the single most likely
  // reason this call fails on a fresh machine.
  if (!nativeIsDriverAvailable()) {
    throw new Error(DRIVER_NOT_INSTALLED_HELP);
  }

  // Create the port in the driver — with one-shot retry if the
  // requested number collides with a zombie from a crashed session.
  // Auto-assignment (requestedPort === 0) can't benefit from healing
  // since there's no specific number to target; in that case we let
  // the driver's own free-port search handle it.
  let result;
  try {
    result = nativeCreatePort(requestedPort);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    const collided = msg.includes(HRESULT_ALREADY_EXISTS);
    if (
      collided &&
      healZombies &&
      requestedPort !== 0 &&
      tryHealZombie(requestedPort)
    ) {
      result = nativeCreatePort(requestedPort);
    } else {
      throw err;
    }
  }

  // Open the companion device and create native bindings.
  // Use createRequire since this is an ESM module loading a .node addon.
  const require = createRequire(import.meta.url);
  const native = require("../addon/ghostcom.node");
  const portBinding: NativePortBinding = native.openPort(
    result.companionIndex,
  );

  return new VirtualPort(result.portNumber, result.companionIndex, portBinding);
}
