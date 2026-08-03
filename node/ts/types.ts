/**
 * Options for creating a new virtual COM port.
 */
export interface CreatePortOptions {
  /**
   * Specific COM port number to assign (e.g., 10 for COM10).
   * If omitted, the driver will auto-assign the lowest available number.
   */
  portNumber?: number;

  /**
   * When the requested port number collides with a zombie (a port the
   * driver still knows about but whose creator process died before
   * `destroy()` could run), destroy the zombie and retry. Defaults to
   * `true`.
   *
   * A zombie is identified by `companionSideOpen === false` — no live
   * process is holding the companion handle. This never disturbs a
   * port that another live process is actually using.
   *
   * Set to `false` to surface the original `STATUS_OBJECT_NAME_COLLISION`
   * error without auto-recovery (e.g. if you want to inspect zombies
   * manually with the `listPorts()` API before cleanup).
   */
  healZombies?: boolean;
}

/**
 * Information about an active virtual COM port.
 */
export interface PortInfo {
  /** The assigned COM port number (e.g., 10 for COM10). */
  portNumber: number;

  /** Internal companion device index. */
  companionIndex: number;

  /** Whether an external application currently has the COM port open. */
  comSideOpen: boolean;

  /** Whether the companion (GhostCOM) side is currently connected. */
  companionSideOpen: boolean;
}

/**
 * Parity mode for the serial line.
 */
export type Parity = "none" | "odd" | "even" | "mark" | "space";

/**
 * Stop bits configuration.
 */
export type StopBits = "one" | "one-five" | "two";

/**
 * Flow control handshake configuration as reported by the COM side.
 */
export interface HandFlow {
  /** Raw SERIAL_HANDFLOW.ControlHandShake bitmask. */
  controlHandshake: number;

  /** Raw SERIAL_HANDFLOW.FlowReplace bitmask. */
  flowReplace: number;

  /** XON buffer threshold. */
  xonLimit: number;

  /** XOFF buffer threshold. */
  xoffLimit: number;
}

/**
 * Special characters configured on the serial port.
 */
export interface SpecialChars {
  eofChar: number;
  errorChar: number;
  breakChar: number;
  eventChar: number;
  xonChar: number;
  xoffChar: number;
}

/**
 * Complete snapshot of all serial control signal state.
 *
 * This is returned on every signal change event and represents the
 * full state of what the COM-side application has configured.
 *
 * The byte stream is agnostic to these settings — they are purely
 * informational and "tappable" by your application.
 */
export interface SignalState {
  /** Monotonically increasing counter. Increments on any change. */
  sequenceNumber: number;

  /** Bitmask of what changed since the last notification. */
  changedMask: number;

  /** Baud rate in bits per second (e.g., 9600, 115200). */
  baudRate: number;

  /** Data bits per character (5, 6, 7, or 8). */
  dataBits: 5 | 6 | 7 | 8;

  /** Stop bits configuration. */
  stopBits: StopBits;

  /** Parity mode. */
  parity: Parity;

  /** Data Terminal Ready — asserted by the COM-side application. */
  dtr: boolean;

  /** Request To Send — asserted by the COM-side application. */
  rts: boolean;

  /** Whether the COM side has asserted a line break. */
  breakState: boolean;

  /** Flow control configuration. */
  handflow: HandFlow;

  /** Special characters (XON, XOFF, etc.). */
  specialChars: SpecialChars;

  /** The COM-side's event wait mask (EV_RXCHAR, EV_TXEMPTY, etc.). */
  waitMask: number;
}

/**
 * Bitmask constants for `SignalState.changedMask`.
 *
 * Use these to determine exactly what changed in a signal event:
 *
 * ```ts
 * port.on("signal", (state) => {
 *   if (state.changedMask & SignalChanged.BAUD) {
 *     console.log(`Baud rate is now ${state.baudRate}`);
 *   }
 * });
 * ```
 */
export const SignalChanged = {
  /** Baud rate was changed. */
  BAUD: 0x0001,

  /** Data bits, stop bits, or parity was changed. */
  LINE_CONTROL: 0x0002,

  /** DTR was asserted or cleared. */
  DTR: 0x0004,

  /** RTS was asserted or cleared. */
  RTS: 0x0008,

  /** Break was set or cleared. */
  BREAK: 0x0010,

  /** Flow control (handshake) configuration changed. */
  HANDFLOW: 0x0020,

  /** Special characters (XON/XOFF, etc.) changed. */
  CHARS: 0x0040,

  /** The COM side's WaitCommEvent mask changed. */
  WAIT_MASK: 0x0080,

  /** An external application opened the COM port. */
  COM_OPEN: 0x0100,

  /** The external application closed the COM port. */
  COM_CLOSE: 0x0200,
} as const;

export type SignalChangedBit =
  (typeof SignalChanged)[keyof typeof SignalChanged];

/**
 * Raw `SERIAL_ERROR_*` bits from `ntddser.h` — the **kernel** namespace,
 * which is what crosses the IOCTL boundary.
 *
 * These are deliberately NOT the Win32 `CE_*` values an application
 * reads back from `ClearCommError`. The serial class translates between
 * the two, and only `OVERRUN`/`CE_OVERRUN` happens to share a number:
 *
 * | this enum      | value | Win32 sees    | value |
 * |----------------|-------|---------------|-------|
 * | `BREAK`        | 0x01  | `CE_BREAK`    | 0x10  |
 * | `FRAMING`      | 0x02  | `CE_FRAME`    | 0x08  |
 * | `OVERRUN`      | 0x04  | `CE_OVERRUN`  | 0x02  |
 * | `QUEUEOVERRUN` | 0x08  | `CE_RXOVER`   | 0x01  |
 * | `PARITY`       | 0x10  | `CE_RXPARITY` | 0x04  |
 *
 * This enum previously held the `CE_*` numbers, so injecting a framing
 * error actually produced a queue overrun.
 *
 * Use with {@link VirtualPort.injectRawErrors} for tests that need
 * exact bit-level control.  For normal use prefer the named flags
 * on {@link InjectableErrors} which this module translates for you.
 */
export const SerialError = {
  /** Line break detected. Surfaces to Win32 as `CE_BREAK` (0x10). */
  BREAK: 0x0001,
  /** Stop bit not detected as expected. Win32 `CE_FRAME` (0x08). */
  FRAMING: 0x0002,
  /** UART hardware FIFO overrun. Win32 `CE_OVERRUN` (0x02). */
  OVERRUN: 0x0004,
  /** Driver's software queue overflowed. Win32 `CE_RXOVER` (0x01). */
  QUEUEOVERRUN: 0x0008,
  /** Parity mismatch on a received byte. Win32 `CE_RXPARITY` (0x04). */
  PARITY: 0x0010,
} as const;

/**
 * Raw `SERIAL_EV_*` bits from `ntddser.h`, used with `WaitCommEvent`.
 * Used as the `fireEventMask` in raw error injection.
 */
export const SerialEvent = {
  RXCHAR: 0x0001,
  RXFLAG: 0x0002,
  TXEMPTY: 0x0004,
  CTS: 0x0008,
  DSR: 0x0010,
  RLSD: 0x0020,
  BREAK: 0x0040,
  ERR: 0x0080,
  RING: 0x0100,
} as const;

/**
 * Modem output signals that the companion side can assert.
 *
 * Through null-modem crossover, these appear on the COM side as:
 * - `dtr` → COM side sees DSR + DCD
 * - `rts` → COM side sees CTS
 */
export interface CompanionSignals {
  dtr?: boolean;
  rts?: boolean;
}

/**
 * Error flags to inject so the COM-side application sees them on its
 * next `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`.
 *
 * These emulate real UART / driver-queue conditions without needing
 * buggy hardware, so you can test application error-handling paths.
 *
 * Error flags are latched (OR-ed into a pending set) and cleared when
 * the COM side reads them — matching real hardware LSR semantics.
 */
export interface InjectableErrors {
  /**
   * Framing error — receiver did not see the stop bit at the expected
   * time. Maps to `CE_FRAME` / `SERIAL_ERROR_FRAMING`.
   */
  framing?: boolean;

  /**
   * Parity mismatch — received parity bit did not match the configured
   * parity. Maps to `CE_RXPARITY` / `SERIAL_ERROR_PARITY`.
   */
  parity?: boolean;

  /**
   * UART FIFO overrun — the hardware receive buffer filled before the
   * CPU could service it; a byte was lost. Maps to `CE_OVERRUN` /
   * `SERIAL_ERROR_OVERRUN`.
   */
  overrun?: boolean;

  /**
   * Driver-queue overflow — the serial driver's software buffer filled
   * before the application read from it; bytes were lost. Maps to
   * `CE_RXOVER` / `SERIAL_ERROR_QUEUEOVERRUN`.
   *
   * Usually you want {@link VirtualPort.setDropPolicy} instead, which
   * sets this flag automatically when companion writes exceed the cap.
   */
  rxOverflow?: boolean;

  /**
   * Line break — a break condition was detected on the line. Maps to
   * `CE_BREAK` / `SERIAL_ERROR_BREAK`. Also fires `EV_BREAK` if the
   * COM side is waiting on it.
   */
  break?: boolean;

  /**
   * Also fire `EV_ERR` via `WaitCommEvent` for any app waiting on
   * error events. Defaults to `true` if any error flag is set.
   */
  fireEvent?: boolean;
}

/**
 * Drop policy — cap the number of bytes queued for the COM side.
 * Writes past the cap are silently dropped from the writer's side
 * but set `CE_RXOVER` + fire `EV_ERR` for the reader. Used to
 * emulate a slow receiver that can't keep up with inbound data.
 *
 * Pass `{ maxRxQueued: 0 }` (or `undefined`) to disable the cap and
 * restore the default blocking-backpressure behavior.
 */
export interface DropPolicy {
  maxRxQueued: number;
}

/**
 * Event map for VirtualPort.
 */
export interface VirtualPortEventMap {
  /**
   * Emitted whenever the COM-side application changes any serial
   * configuration or control signal.
   */
  signal: [state: SignalState];

  /** Emitted when an external application opens the COM port. */
  "com-open": [];

  /** Emitted when the external application closes the COM port. */
  "com-close": [];

  /** Emitted on unrecoverable errors. */
  error: [error: Error];
}
