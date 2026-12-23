import { JsonCodec } from "../codec/json/codec.ts";
import { InvalidDurationError } from "../errors.ts";
import {
    MAX_DURATION_SECONDS,
    type SubSecond,
    splitDuration,
    type UnsignedSeconds,
} from "../internal/epoch.ts";
import { escapeRegex } from "../internal/escape-regex.ts";
import { Colour, INSPECT, type InspectOptions, paint } from "../internal/inspect.ts";
import { DURATION_SYMBOL, hasSymbol, markSymbol } from "../utils/symbols.ts";
import { Value } from "./value.ts";

export type DurationTuple = [number | bigint, number | bigint] | [number | bigint] | [];

const NANOSECOND = 1n;
const MICROSECOND = 1000n * NANOSECOND;
const MILLISECOND = 1000n * MICROSECOND;
const SECOND = 1000n * MILLISECOND;
const MINUTE = 60n * SECOND;
const HOUR = 60n * MINUTE;
const DAY = 24n * HOUR;
const WEEK = 7n * DAY;
const YEAR = 365n * DAY;

const UNITS = new Map([
    ["ns", NANOSECOND],
    ["\u00b5s", MICROSECOND],
    ["\u03bcs", MICROSECOND],
    ["us", MICROSECOND],
    ["ms", MILLISECOND],
    ["s", SECOND],
    ["m", MINUTE],
    ["h", HOUR],
    ["d", DAY],
    ["w", WEEK],
    ["y", YEAR],
]);

const UNITS_REVERSED = Array.from(UNITS).reduce((map, [unit, size]) => {
    map.set(size, unit);
    return map;
}, new Map<bigint, string>());

const DURATION_PART_REGEX = new RegExp(
    `^(\\d+)\\.?\\d*(${Array.from(UNITS.keys()).map(escapeRegex).join("|")})`,
);

const FLOAT_DURATION_REGEX = new RegExp(
    `^(\\d+(?:\\.\\d+)?)(${Array.from(UNITS.keys()).map(escapeRegex).join("|")})$`,
);

/**
 * A SurrealQL duration value with support for parsing, formatting, arithmetic, and nanosecond precision.
 */
export class Duration extends Value {
    static override [Symbol.hasInstance](instance: unknown): boolean {
        return hasSymbol(instance, DURATION_SYMBOL);
    }

    /** Never negative, and never past what the server holds */
    private readonly _seconds: UnsignedSeconds;
    private readonly _nanoseconds: SubSecond;

    /**
     * Constructs a new Duration by cloning an existing duration
     *
     * @param input Duration input
     */
    constructor(input: Duration);

    /**
     * Constructs a new Duration from a tuple representation
     *
     * @param input Second and nanosecond tuple
     */
    constructor(input: DurationTuple);

    /**
     * Constructs a new Duration from a human-readable string, e.g. "1h30m"
     *
     * @param input Duration string
     */
    constructor(input: string);

    // Shadow implementation
    constructor(input: Duration | DurationTuple | string) {
        super();

        if (input instanceof Duration) {
            this._seconds = input._seconds;
            this._nanoseconds = input._nanoseconds;
        } else if (typeof input === "string") {
            [this._seconds, this._nanoseconds] = Duration.#unsigned(...Duration.parseString(input));
        } else {
            const s = typeof input[0] === "bigint" ? input[0] : BigInt(Math.floor(input[0] ?? 0));
            const ns = typeof input[1] === "bigint" ? input[1] : BigInt(Math.floor(input[1] ?? 0));
            [this._seconds, this._nanoseconds] = Duration.#unsigned(s, ns);
        }
        markSymbol(this, DURATION_SYMBOL);
    }

    /**
     * A duration's parts, or a refusal: a negative duration, which 2.x rendered and encoded as
     * zero, and one longer than the server holds, which the wire would wrap
     */
    static #unsigned(seconds: bigint, nanoseconds: bigint): readonly [UnsignedSeconds, SubSecond] {
        const parts = splitDuration(seconds, nanoseconds);
        if (parts) return parts;
        const total = seconds * SECOND + nanoseconds;
        throw new InvalidDurationError(
            total < 0n
                ? `A duration is never negative, not ${total}ns`
                : `A duration is at most ${MAX_DURATION_SECONDS}s and 999999999ns, not ${total}ns`,
        );
    }

    equals(other: unknown): boolean {
        if (!(other instanceof Duration)) return false;
        return this._seconds === other._seconds && this._nanoseconds === other._nanoseconds;
    }

    toJSON(): unknown {
        if (Value._useExperimentalToJson) {
            return JsonCodec.DEFAULT.encode(this);
        }
        return this.toString();
    }

    /**
     * @returns Human readable duration string
     */
    toString(): string {
        let remainingSeconds: bigint = this._seconds;
        let result = "";

        for (const [size, unit] of Array.from(UNITS_REVERSED).reverse()) {
            if (size >= SECOND) {
                const amount = remainingSeconds / (size / SECOND);
                if (amount > 0n) {
                    remainingSeconds %= size / SECOND;
                    result += `${amount}${unit}`;
                }
            }
        }

        let remainingNanoseconds = remainingSeconds * SECOND + this._nanoseconds;

        for (const [size, unit] of Array.from(UNITS_REVERSED).reverse()) {
            if (size < SECOND) {
                const amount = remainingNanoseconds / size;
                if (amount > 0n) {
                    remainingNanoseconds %= size;
                    result += `${amount}${unit}`;
                }
            }
        }

        return result || "0ns";
    }

    /** The form `util.inspect` gives this value, as 2.2.2 did: its text. */
    [INSPECT](_depth: number, options: InspectOptions): string {
        return paint(this.toString(), Colour.cyan, options);
    }

    /**
     * Converts the duration to a tuple
     */
    toCompact(): [bigint, bigint] | [bigint] | [] {
        return this._nanoseconds > 0n
            ? [this._seconds, this._nanoseconds]
            : this._seconds > 0n
              ? [this._seconds]
              : [];
    }

    /**
     * Parses a duration string like "1h30m"
     *
     * @param input Input string
     * @returns [seconds, nanoseconds]
     */
    static parseString(input: string): [bigint, bigint] {
        let seconds = 0n;
        let nanoseconds = 0n;
        let left = input;

        while (left !== "") {
            const match = left.match(DURATION_PART_REGEX);
            if (match) {
                const amount = BigInt(match[1]);
                const unit = match[2];
                const factor = UNITS.get(unit);
                if (!factor) throw new InvalidDurationError(`Invalid duration unit: ${unit}`);

                if (factor >= SECOND) {
                    seconds += amount * (factor / SECOND);
                } else {
                    nanoseconds += amount * factor;
                }

                left = left.slice(match[0].length);
            } else {
                throw new InvalidDurationError("Could not match a next duration part");
            }
        }

        seconds += nanoseconds / SECOND;
        nanoseconds %= SECOND;
        return [seconds, nanoseconds];
    }

    /**
     * Compare this duration with another
     *
     * @param other The duration to compare with
     * @returns -1 if this is shorter, 0 if equal, 1 if this is longer
     */
    compare(other: Duration): number {
        if (this._seconds < other._seconds) return -1;
        if (this._seconds > other._seconds) return 1;
        if (this._nanoseconds < other._nanoseconds) return -1;
        if (this._nanoseconds > other._nanoseconds) return 1;
        return 0;
    }

    /**
     * Adds two durations together
     *
     * @param other The duration to add
     * @returns The resulting duration
     */
    add(other: Duration): Duration {
        let sec = this._seconds + other._seconds;
        let ns = this._nanoseconds + other._nanoseconds;
        if (ns >= SECOND) {
            sec += 1n;
            ns -= SECOND;
        }
        return new Duration([sec, ns]);
    }

    /**
     * Subtracts another duration from this one
     *
     * @param other The duration to subtract
     * @returns The resulting duration
     */
    sub(other: Duration): Duration {
        let sec = this._seconds - other._seconds;
        let ns = this._nanoseconds - other._nanoseconds;
        if (ns < 0n) {
            sec -= 1n;
            ns += SECOND;
        }
        return new Duration([sec, ns]);
    }

    /**
     * Multiplies the duration by a scalar
     *
     * @param factor The factor to multiply by
     * @returns The resulting duration
     */
    mul(factor: number | bigint): Duration {
        const factorBig = typeof factor === "bigint" ? factor : BigInt(Math.floor(factor));
        const totalNs = this._seconds * SECOND + this._nanoseconds;
        const resultNs = totalNs * factorBig;
        return new Duration([resultNs / SECOND, resultNs % SECOND]);
    }

    /**
     * Divides the duration
     *
     * @param divisor The duration or scalar to divide by
     * @returns A new Duration or ratio (unitless bigint)
     */
    div(divisor: Duration): bigint;
    div(divisor: number | bigint): Duration;
    div(divisor: number | bigint | Duration): bigint | Duration {
        if (typeof divisor === "object" && divisor instanceof Duration) {
            const a = this._seconds * SECOND + this._nanoseconds;
            const b = divisor._seconds * SECOND + divisor._nanoseconds;
            if (b === 0n) throw new InvalidDurationError("Division by zero duration");
            return a / b;
        }
        const divisorBig = typeof divisor === "bigint" ? divisor : BigInt(Math.floor(divisor));
        if (divisorBig === 0n) throw new InvalidDurationError("Division by zero");
        const totalNs = this._seconds * SECOND + this._nanoseconds;
        const resultNs = totalNs / divisorBig;
        return new Duration([resultNs / SECOND, resultNs % SECOND]);
    }

    /**
     * Computes the remainder after division
     *
     * @param mod The divisor
     * @returns The remainder duration
     */
    mod(mod: Duration): Duration {
        const a = this._seconds * SECOND + this._nanoseconds;
        const b = mod._seconds * SECOND + mod._nanoseconds;
        if (b === 0n) throw new InvalidDurationError("Modulo by zero duration");
        const resultNs = a % b;
        return new Duration([resultNs / SECOND, resultNs % SECOND]);
    }

    /**
     * Total nanoseconds in this duration
     */
    get nanoseconds(): bigint {
        return this._seconds * SECOND + this._nanoseconds;
    }

    /**
     * Total microseconds
     */
    get microseconds(): bigint {
        return this.nanoseconds / MICROSECOND;
    }

    /**
     * Total milliseconds
     */
    get milliseconds(): bigint {
        return this.nanoseconds / MILLISECOND;
    }

    /**
     * Whole seconds in the duration
     */
    get seconds(): bigint {
        return this._seconds;
    }

    /**
     * Total whole minutes in the duration
     */
    get minutes(): bigint {
        return this._seconds / (MINUTE / SECOND);
    }

    /**
     * Total whole hours in the duration
     */
    get hours(): bigint {
        return this._seconds / (HOUR / SECOND);
    }

    /**
     * Total whole days in the duration
     */
    get days(): bigint {
        return this._seconds / (DAY / SECOND);
    }

    /**
     * Total whole weeks in the duration
     */
    get weeks(): bigint {
        return this._seconds / (WEEK / SECOND);
    }

    /**
     * Total whole years in the duration
     */
    get years(): bigint {
        return this._seconds / (YEAR / SECOND);
    }

    /**
     * Creates a Duration from nanoseconds
     *
     * @param ns Nanoseconds value
     * @returns The resulting duration
     */
    static nanoseconds(ns: number | bigint): Duration {
        const n = typeof ns === "bigint" ? ns : BigInt(Math.floor(ns));
        return new Duration([n / SECOND, n % SECOND]);
    }

    /**
     * Creates a Duration from microseconds
     *
     * @param µs Microseconds value
     * @returns The resulting duration
     */
    static microseconds(µs: number | bigint): Duration {
        const n = typeof µs === "bigint" ? µs : BigInt(Math.floor(µs));
        return Duration.nanoseconds(n * MICROSECOND);
    }

    /**
     * Creates a Duration from milliseconds
     *
     * @param ms Milliseconds value
     * @returns The resulting duration
     */
    static milliseconds(ms: number | bigint): Duration {
        const n = typeof ms === "bigint" ? ms : BigInt(Math.floor(ms));
        return Duration.nanoseconds(n * MILLISECOND);
    }

    /**
     * Creates a Duration from seconds
     *
     * @param s Seconds value
     * @returns The resulting duration
     */
    static seconds(s: number | bigint): Duration {
        const n = typeof s === "bigint" ? s : BigInt(Math.floor(s));
        return new Duration([n, 0n]);
    }

    /**
     * Creates a Duration from minutes
     *
     * @param m Minutes value
     * @returns The resulting duration
     */
    static minutes(m: number | bigint): Duration {
        const n = typeof m === "bigint" ? m : BigInt(Math.floor(m));
        return new Duration([n * (MINUTE / SECOND), 0n]);
    }

    /**
     * Creates a Duration from hours
     *
     * @param h Hours value
     * @returns The resulting duration
     */
    static hours(h: number | bigint): Duration {
        const n = typeof h === "bigint" ? h : BigInt(Math.floor(h));
        return new Duration([n * (HOUR / SECOND), 0n]);
    }

    /**
     * Creates a Duration from days
     *
     * @param d Days value
     * @returns The resulting duration
     */
    static days(d: number | bigint): Duration {
        const n = typeof d === "bigint" ? d : BigInt(Math.floor(d));
        return new Duration([n * (DAY / SECOND), 0n]);
    }

    /**
     * Creates a Duration from weeks
     *
     * @param w Weeks value
     * @returns The resulting duration
     */
    static weeks(w: number | bigint): Duration {
        const n = typeof w === "bigint" ? w : BigInt(Math.floor(w));
        return new Duration([n * (WEEK / SECOND), 0n]);
    }

    /**
     * Creates a Duration from years
     *
     * @param y Years value
     * @returns The resulting duration
     */
    static years(y: number | bigint): Duration {
        const n = typeof y === "bigint" ? y : BigInt(Math.floor(y));
        return new Duration([n * (YEAR / SECOND), 0n]);
    }

    /**
     * Parses a duration from a float string with a single time unit, e.g. "1.998487792s", "1.5m", "500.0ms"
     *
     * @param input Float duration string
     * @returns The resulting duration
     */
    static parseFloat(input: string): Duration {
        const match = input.match(FLOAT_DURATION_REGEX);

        if (!match) {
            throw new InvalidDurationError(`Invalid float duration string: ${input}`);
        }

        const numStr = match[1];
        const unit = match[2];
        const factor = UNITS.get(unit);

        if (!factor) throw new InvalidDurationError(`Invalid duration unit: ${unit}`);

        const [intPart, fracPart = ""] = numStr.split(".");
        const scale = 10n ** BigInt(fracPart.length);
        const scaledValue = BigInt(intPart) * scale + BigInt(fracPart || "0");
        const totalNs = (scaledValue * factor) / scale;

        return new Duration([totalNs / SECOND, totalNs % SECOND]);
    }

    /**
     * Measures the elapsed time since the function was called
     * If the Performance API is available, it uses it to measure the elapsed time in nanoseconds
     *
     * @returns A function that returns the elapsed time as a Duration
     */
    static measure(): () => Duration {
        if (typeof performance !== "undefined" && performance.now) {
            const start = performance.now();
            return () => {
                const end = performance.now();
                return Duration.nanoseconds((end - start) * 1000000);
            };
        }

        const start = Date.now();
        return () => {
            const end = Date.now();
            return Duration.milliseconds(end - start);
        };
    }
}
