import { JsonCodec } from "../codec/json/codec.ts";
import { InvalidDateError } from "../errors.ts";
import { DATE_SECONDS_LIMIT, formatIsoSeconds, parseDateTime } from "../internal/calendar.ts";
import { NANOS_PER_SECOND, type SubSecond, split } from "../internal/epoch.ts";
import { Colour, INSPECT, type InspectOptions, paint } from "../internal/inspect.ts";
import { DATETIME_SYMBOL, hasSymbol, markSymbol } from "../utils/symbols.ts";
import { Duration } from "./duration.ts";
import { Value } from "./value.ts";

// Time unit definitions in nanoseconds
const NANOSECOND = 1n;
const MICROSECOND = 1000n * NANOSECOND;
const MILLISECOND = 1000n * MICROSECOND;
const SECOND = NANOS_PER_SECOND;

/**
 * The high-resolution clock of Node and Bun, `process.hrtime.bigint`, where the engine has one.
 * It is read through `globalThis`, so the package needs no Node types to compile.
 */
const hrtime: (() => bigint) | undefined = (() => {
    // A type assertion at a boundary: `process` is a global of some engines only, where
    // `hrtime.bigint` gives a bigint; that it is a function is checked before it is used
    const clock = (globalThis as { process?: { hrtime?: { bigint?: () => bigint } } }).process
        ?.hrtime;
    const read = clock?.bigint;
    return typeof read === "function" ? () => read.call(clock) : undefined;
})();

export type DateTimeTuple = [number | bigint, number | bigint];

/**
 * A SurrealQL datetime value with support for parsing, formatting, arithmetic, and nanosecond precision.
 */
export class DateTime extends Value {
    static override [Symbol.hasInstance](instance: unknown): boolean {
        return hasSymbol(instance, DATETIME_SYMBOL);
    }

    private readonly _seconds: bigint;
    /** Never negative: a moment before 1970 is the second below it and a fraction forwards */
    private readonly _nanoseconds: SubSecond;

    private static loadHr = hrtime
        ? {
              ns: hrtime(),
              ms: BigInt(Date.now()),
          }
        : undefined;

    /**
     * Constructs a new DateTime with the current time, equivalent to `DateTime.now()`
     */
    constructor();

    /**
     * Constructs a new DateTime by cloning an existing datetime
     *
     * @param input DateTime input
     */
    constructor(input: DateTime);

    /**
     * Constructs a new DateTime from a JavaScript Date object
     *
     * @param input Date input
     */
    constructor(input: Date);

    /**
     * Constructs a new DateTime from a tuple representation
     *
     * @param input Second and nanosecond tuple
     */
    constructor(input: DateTimeTuple);

    /**
     * Constructs a new DateTime from an ISO String
     *
     * @param input ISO String string
     */
    constructor(input: string);

    /**
     * Constructs a new DateTime from a number or bigint
     *
     * @param input Number or bigint input
     */
    constructor(input: number | bigint);

    // Shadow implementation
    constructor(input?: DateTime | Date | DateTimeTuple | string | number | bigint) {
        super();

        if (input === undefined) {
            const now = DateTime.now();
            this._seconds = now._seconds;
            this._nanoseconds = now._nanoseconds;
        } else if (input instanceof DateTime) {
            this._seconds = input._seconds;
            this._nanoseconds = input._nanoseconds;
        } else if (input instanceof Date) {
            const time = input.getTime();
            if (Number.isNaN(time)) {
                throw new InvalidDateError(input);
            }
            [this._seconds, this._nanoseconds] = split(0n, BigInt(time) * MILLISECOND);
        } else if (typeof input === "string") {
            const [s, ns] = DateTime.parseString(input);
            [this._seconds, this._nanoseconds] = split(s, ns);
        } else if (typeof input === "number") {
            [this._seconds, this._nanoseconds] = split(BigInt(Math.floor(input)), 0n);
        } else if (typeof input === "bigint") {
            [this._seconds, this._nanoseconds] = split(input, 0n);
        } else {
            const s = typeof input[0] === "bigint" ? input[0] : BigInt(Math.floor(input[0] ?? 0));
            const ns = typeof input[1] === "bigint" ? input[1] : BigInt(Math.floor(input[1] ?? 0));
            [this._seconds, this._nanoseconds] = split(s, ns);
        }
        markSymbol(this, DATETIME_SYMBOL);
    }

    equals(other: unknown): boolean {
        if (!(other instanceof DateTime)) return false;
        return this._seconds === other._seconds && this._nanoseconds === other._nanoseconds;
    }

    toJSON(): unknown {
        if (Value._useExperimentalToJson) {
            return JsonCodec.DEFAULT.encode(this);
        }
        return this.toISOString();
    }

    /**
     * @returns The ISO 8601 string representation of the datetime
     */
    toString(): string {
        return this.toISOString();
    }

    /** The form `util.inspect` gives this value, as 2.2.2 did: its ISO text. */
    [INSPECT](_depth: number, options: InspectOptions): string {
        return paint(this.toISOString(), Colour.purple, options);
    }

    /**
     * Converts the datetime to a tuple
     */
    toCompact(): [bigint, bigint] {
        return [this._seconds, this._nanoseconds];
    }

    /**
     * Formats the datetime as an ISO 8601 string
     */
    toISOString(): string {
        // The whole seconds are formatted by Date and the fraction is written after them, so a
        // moment before 1970 is never rounded into the wrong second. Past what `Date` holds,
        // where it throws, the second is written by the same rule, so that a datetime can always
        // be read out and the codecs refuse it as out of range rather than throw
        const s = this._seconds;
        const isoString =
            s >= -DATE_SECONDS_LIMIT && s <= DATE_SECONDS_LIMIT
                ? new Date(Number(s) * 1000).toISOString()
                : formatIsoSeconds(s);

        if (this._nanoseconds === 0n) {
            return isoString;
        }

        const nanoseconds = this._nanoseconds.toString().padStart(9, "0");
        const trimmed = nanoseconds.replace(/0+$/, "");

        return isoString.replace(/\.\d{3}Z$/, `.${trimmed}Z`);
    }

    /**
     * Converts to JavaScript Date object
     */
    toDate(): Date {
        const milliseconds =
            Number(this._seconds) * 1000 + Math.floor(Number(this._nanoseconds) / 1000000);
        return new Date(milliseconds);
    }

    /**
     * Parses a datetime string
     *
     * @param input Input string (ISO 8601 format)
     * @returns [seconds, nanoseconds] tuple
     */
    static parseString(input: string): [bigint, bigint] {
        // Read by the server's rule, with no fallback to `Date.parse`: that rolled 2023-02-29
        // into March, dropped every digit past the millisecond and read a time with no zone in
        // the machine's own zone
        const parsed = parseDateTime(input);
        if (parsed === undefined) {
            throw new InvalidDateError(`Invalid datetime format: ${input}`);
        }
        return [parsed[0], parsed[1]];
    }

    /**
     * Adds a duration to this datetime
     *
     * @param duration The duration to add
     * @returns The new datetime instance
     */
    add(duration: Duration): DateTime {
        const [durSeconds, durNanoseconds] = duration.toCompact();
        return new DateTime([
            this._seconds + (durSeconds || 0n),
            this._nanoseconds + (durNanoseconds || 0n),
        ]);
    }

    /**
     * Subtracts a duration from this datetime
     *
     * @param duration The duration to subtract
     * @returns The new datetime instance
     */
    sub(duration: Duration): DateTime {
        const [durSeconds, durNanoseconds] = duration.toCompact();
        return new DateTime([
            this._seconds - (durSeconds || 0n),
            this._nanoseconds - (durNanoseconds || 0n),
        ]);
    }

    /**
     * Calculates the duration between two datetimes
     *
     * @param other The other datetime
     */
    diff(other: DateTime): Duration {
        const totalThis = this._seconds * SECOND + this._nanoseconds;
        const totalOther = other._seconds * SECOND + other._nanoseconds;
        const diff = totalThis > totalOther ? totalThis - totalOther : totalOther - totalThis;

        return Duration.nanoseconds(diff);
    }

    /**
     * Compares this DateTime with another
     *
     * @param other The DateTime to compare with
     * @returns -1 if other is after, 0 if equal, 1 if other is before
     */
    compare(other: DateTime): number {
        const a = this.nanoseconds;
        const b = other.nanoseconds;
        if (a < b) return -1;
        if (a > b) return 1;
        return 0;
    }

    /** Total nanoseconds since Unix epoch */
    get nanoseconds(): bigint {
        return this._seconds * SECOND + this._nanoseconds;
    }

    /** Total microseconds since Unix epoch */
    get microseconds(): bigint {
        return this.nanoseconds / MICROSECOND;
    }

    /** Total milliseconds since Unix epoch */
    get milliseconds(): number {
        return Number(this.nanoseconds / MILLISECOND);
    }

    /** Seconds since Unix epoch */
    get seconds(): number {
        return Number(this._seconds);
    }

    /**
     * Creates a DateTime from nanoseconds since Unix epoch
     *
     * @param ns Nanoseconds value
     */
    static fromEpochNanoseconds(ns: number | bigint): DateTime {
        const n = typeof ns === "bigint" ? ns : BigInt(Math.floor(ns));
        return new DateTime([0n, n]);
    }

    /**
     * Creates a DateTime from microseconds since Unix epoch
     *
     * @param µs Microseconds value
     */
    static fromEpochMicroseconds(µs: number | bigint): DateTime {
        const n = typeof µs === "bigint" ? µs : BigInt(Math.floor(µs));
        return DateTime.fromEpochNanoseconds(n * MICROSECOND);
    }

    /**
     * Creates a DateTime from milliseconds since Unix epoch
     *
     * @param ms Milliseconds value
     */
    static fromEpochMilliseconds(ms: number | bigint): DateTime {
        const n = typeof ms === "bigint" ? ms : BigInt(Math.floor(ms));
        return DateTime.fromEpochNanoseconds(n * MILLISECOND);
    }

    /**
     * Creates a DateTime from seconds since Unix epoch
     *
     * @param s Seconds value
     */
    static fromEpochSeconds(s: number | bigint): DateTime {
        const n = typeof s === "bigint" ? s : BigInt(Math.floor(s));
        return new DateTime([n, 0n]);
    }

    /**
     * Returns a new DateTime representing the current time
     */
    static now(): DateTime {
        if (DateTime.loadHr && hrtime) {
            const diffNs = hrtime() - DateTime.loadHr.ns;
            const totalNanoseconds = DateTime.loadHr.ms * 1000000n + diffNs;
            const seconds = totalNanoseconds / 1000000000n;
            const nanoseconds = totalNanoseconds % 1000000000n;
            return new DateTime([seconds, nanoseconds]);
        }

        if (typeof performance !== "undefined" && performance.now && performance.timeOrigin) {
            const totalMilliseconds = performance.timeOrigin + performance.now();
            const seconds = BigInt(Math.floor(totalMilliseconds / 1000));
            const nanoseconds = BigInt(Math.floor((totalMilliseconds % 1000) * 1000000));
            return new DateTime([seconds, nanoseconds]);
        }

        const now = Date.now();
        const seconds = BigInt(Math.floor(now / 1000));
        const nanoseconds = BigInt((now % 1000) * 1000000);

        return new DateTime([seconds, nanoseconds]);
    }

    /**
     * Returns a new DateTime representing the Unix epoch (1970-01-01T00:00:00Z)
     */
    static epoch(): DateTime {
        return new DateTime([0n, 0n]);
    }
}
