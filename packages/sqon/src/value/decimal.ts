import { JsonCodec } from "../codec/json/codec.ts";
import { InvalidDecimalError } from "../errors.ts";
import { Colour, INSPECT, type InspectOptions, paint } from "../internal/inspect.ts";
import { DECIMAL_SYMBOL, hasSymbol, markSymbol } from "../utils/symbols.ts";
import { Value } from "./value.ts";

export type DecimalTuple = [bigint, bigint, number];

/**
 * The text of a decimal: a sign, digits with an optional point, and an optional exponent. No
 * whitespace, no `NaN` and no `Infinity`. A digit comes first or straight after the point. The
 * groups are the sign, the whole digits, the fraction's digits and the exponent.
 */
const DECIMAL_TEXT = /^([+-]?)(?=\.?\d)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/**
 * A SurrealQL decimal number value with support for parsing, formatting, arithmetic, and high precision.
 */
export class Decimal extends Value {
    static override [Symbol.hasInstance](instance: unknown): boolean {
        return hasSymbol(instance, DECIMAL_SYMBOL);
    }

    private readonly _int: bigint;
    private readonly _frac: bigint;
    private readonly _scale: number;

    /**
     * Constructs a new Decimal by cloning an existing Decimal
     *
     * @param input Decimal input
     */
    constructor(input: Decimal);

    /**
     * Constructs a new Decimal from a scientific notation string
     *
     * @param input String input
     */
    constructor(input: string);

    /**
     * Constructs a new Decimal from a number or bigint
     *
     * @param input Number or bigint input
     */
    constructor(input: number | bigint);

    /**
     * Constructs a new Decimal from a tuple [int, frac, scale]
     *
     * @param input Tuple input
     */
    constructor(input: DecimalTuple);

    // Shadow implementation
    constructor(input: Decimal | string | number | bigint | DecimalTuple) {
        super();

        if (input instanceof Decimal) {
            this._int = input._int;
            this._frac = input._frac;
            this._scale = input._scale;
        } else if (typeof input === "bigint") {
            this._int = input;
            this._frac = 0n;
            this._scale = 0;
        } else if (Array.isArray(input)) {
            let [int, frac, scale] = input;
            const maxFrac = 10n ** BigInt(scale);
            if (frac >= maxFrac) {
                int += frac / maxFrac;
                frac %= maxFrac;
            }
            this._int = int;
            this._frac = frac;
            this._scale = scale;
        } else {
            // A number is read through its shortest text, which is exact for every finite
            // number and in scientific notation past 1e21 and below 1e-6
            if (typeof input === "number" && !Number.isFinite(input)) {
                throw new InvalidDecimalError(`A decimal is a finite number, not ${input}`);
            }

            const text = typeof input === "number" ? String(input) : input;
            const parts = DECIMAL_TEXT.exec(text);

            // Text that is not a number is refused: it was read as zero before
            if (!parts) {
                throw new InvalidDecimalError(`Invalid decimal: ${JSON.stringify(text)}`);
            }

            const [, sign = "", whole = "", fraction = "", exponent] = parts;

            if (exponent !== undefined) {
                const dec = Decimal.fromScientificNotation(
                    `${sign}${whole || "0"}${fraction ? `.${fraction}` : ""}e${exponent}`,
                );
                this._int = dec._int;
                this._frac = dec._frac;
                this._scale = dec._scale;
            } else {
                const negative = sign === "-";
                const absInt = BigInt(whole || "0");
                const absFrac = BigInt(fraction || "0");

                this._int = negative ? -absInt : absInt;
                this._frac = negative ? -absFrac : absFrac;
                // An integer keeps the one place 2.x gave it
                this._scale = fraction.length || 1;
            }
        }
        markSymbol(this, DECIMAL_SYMBOL);
    }

    equals(other: unknown): boolean {
        if (!(other instanceof Decimal)) return false;
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        const scale = Math.max(a.scale, b.scale);
        const aVal = a.value * 10n ** BigInt(scale - a.scale);
        const bVal = b.value * 10n ** BigInt(scale - b.scale);
        return aVal === bVal;
    }

    toJSON(): unknown {
        if (Value._useExperimentalToJson) {
            return JsonCodec.DEFAULT.encode(this);
        }
        return this.toString();
    }

    /**
     * @returns The canonical string representation of the decimal with
     * trailing zeros in fractional part trimmed
     */
    toString(): string {
        const sign = this._int < 0n || this._frac < 0n ? "-" : "";
        const absInt = this._int < 0n ? -this._int : this._int;
        const absFrac = this._frac < 0n ? -this._frac : this._frac;

        if (this._scale === 0) {
            return `${sign}${absInt}`;
        }

        let fracStr = absFrac.toString().padStart(this._scale, "0");

        let end = fracStr.length;
        while (end > 0 && fracStr.charCodeAt(end - 1) === 48) {
            end--;
        }
        fracStr = fracStr.slice(0, end);

        return fracStr === "" ? `${sign}${absInt}` : `${sign}${absInt}.${fracStr}`;
    }

    /** The form `util.inspect` gives this value, as 2.2.2 did: its text with the `dec` suffix. */
    [INSPECT](_depth: number, options: InspectOptions): string {
        return paint(`${this.toString()}dec`, Colour.yellow, options);
    }

    /** Returns the integer part of the number */
    get int(): bigint {
        return this._int;
    }

    /** Returns the fractional part of the number */
    get frac(): bigint {
        return this._frac;
    }

    /** Returns the scale (number of decimal places) */
    get scale(): number {
        return this._scale;
    }

    /**
     * Adds another Decimal to this one
     *
     * @param other The Decimal to add
     * @returns A new Decimal representing the sum
     */
    add(other: Decimal): Decimal {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        const scale = Math.max(a.scale, b.scale);
        const scaleDiffA = BigInt(scale - a.scale);
        const scaleDiffB = BigInt(scale - b.scale);
        const valA = a.value * 10n ** scaleDiffA;
        const valB = b.value * 10n ** scaleDiffB;
        const sum = valA + valB;
        const intPart = sum / 10n ** BigInt(scale);
        const fracPart = sum % 10n ** BigInt(scale);
        return new Decimal([intPart, fracPart, scale]);
    }

    /**
     * Subtracts another Decimal from this one
     *
     * @param other The Decimal to subtract
     * @returns A new Decimal representing the difference
     */
    sub(other: Decimal): Decimal {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        const scale = Math.max(a.scale, b.scale);
        const factorA = 10n ** BigInt(scale - a.scale);
        const factorB = 10n ** BigInt(scale - b.scale);
        const valA = a.value * factorA;
        const valB = b.value * factorB;
        const result = valA - valB;
        const intPart = result / 10n ** BigInt(scale);
        const fracPart = result % 10n ** BigInt(scale);
        return new Decimal([intPart, fracPart, scale]);
    }

    /**
     * Multiplies this Decimal by another
     *
     * @param other The Decimal to multiply by
     * @returns A new Decimal representing the product
     */
    mul(other: Decimal): Decimal {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        const result = a.value * b.value;
        const scale = a.scale + b.scale;
        const intPart = result / 10n ** BigInt(scale);
        const fracPart = result % 10n ** BigInt(scale);
        return new Decimal([intPart, fracPart, scale]);
    }

    /**
     * Divides this Decimal by another, with fixed precision
     *
     * @param other The Decimal to divide by
     * @returns A new Decimal representing the quotient
     */
    div(other: Decimal): Decimal {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        if (b.value === 0n) throw new InvalidDecimalError("Division by zero");
        const targetScale = 38;
        const scaleDiff = BigInt(targetScale + b.scale - a.scale);
        const scaledA = a.value * 10n ** scaleDiff;
        const result = scaledA / b.value;
        const intPart = result / 10n ** BigInt(targetScale);
        const fracPart = result % 10n ** BigInt(targetScale);
        return new Decimal([intPart, fracPart, targetScale]);
    }

    /**
     * Computes the remainder of this Decimal divided by another
     *
     * @param other The divisor Decimal
     * @returns A new Decimal representing the remainder
     */
    mod(other: Decimal): Decimal {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();

        if (b.value === 0n) throw new InvalidDecimalError("Modulo by zero");

        const scale = Math.max(a.scale, b.scale);
        const scaleDiffA = BigInt(scale - a.scale);
        const scaleDiffB = BigInt(scale - b.scale);

        const valA = a.value * 10n ** scaleDiffA;
        const valB = b.value * 10n ** scaleDiffB;

        const result = valA % valB;
        const intPart = result / 10n ** BigInt(scale);
        const fracPart = result % 10n ** BigInt(scale);

        return new Decimal([intPart, fracPart, scale]);
    }

    /**
     * Returns the absolute value of this Decimal
     * @returns A new Decimal with non-negative components
     */
    abs(): Decimal {
        return this._int < 0n || this._frac < 0n
            ? new Decimal([
                  this._int < 0n ? -this._int : this._int,
                  this._frac < 0n ? -this._frac : this._frac,
                  this._scale,
              ])
            : this;
    }

    /**
     * Returns the negated value of this Decimal
     * @returns A new Decimal with inverted sign
     */
    neg(): Decimal {
        return new Decimal([-this._int, -this._frac, this._scale]);
    }

    /**
     * Checks if the value is exactly zero
     * @returns True if both int and frac parts are zero
     */
    isZero(): boolean {
        return this._int === 0n && this._frac === 0n;
    }

    /**
     * Checks if the value is negative
     * @returns True if negative
     */
    isNegative(): boolean {
        return this._int < 0n || (this._int === 0n && this._frac < 0n);
    }

    /**
     * Compares this Decimal with another
     *
     * @param other The Decimal to compare with
     * @returns -1 if less, 0 if equal, 1 if greater
     */
    compare(other: Decimal): number {
        const a = this.toBigIntWithScale();
        const b = other.toBigIntWithScale();
        const scale = Math.max(a.scale, b.scale);
        const aVal = a.value * 10n ** BigInt(scale - a.scale);
        const bVal = b.value * 10n ** BigInt(scale - b.scale);
        if (aVal < bVal) return -1;
        if (aVal > bVal) return 1;
        return 0;
    }

    /**
     * Rounds the Decimal to a fixed number of decimal places
     *
     * @param precision Number of digits to keep after the decimal point
     * @returns The new decimal instance
     */
    round(precision: number): Decimal {
        if (precision < 0) throw new InvalidDecimalError("Precision must be >= 0");

        const full = this.toBigIntWithScale();

        if (this._scale <= precision) {
            const factor = 10n ** BigInt(precision - this._scale);
            const newValue = full.value * factor;
            const intPart = newValue / 10n ** BigInt(precision);
            const fracPart = newValue % 10n ** BigInt(precision);
            return new Decimal([intPart, fracPart, precision]);
        }

        const factor = 10n ** BigInt(this._scale - precision);
        const half = factor / 2n;
        const rounded =
            full.value >= 0n ? (full.value + half) / factor : (full.value - half) / factor;
        const intPart = rounded / 10n ** BigInt(precision);
        const fracPart = rounded % 10n ** BigInt(precision);
        return new Decimal([intPart, fracPart, precision]);
    }

    /**
     * Converts the number to fixed-point notation string
     *
     * @param precision Number of digits after the decimal point
     */
    toFixed(precision: number): string {
        const rounded = this.round(precision);
        const sign = rounded.int < 0n || rounded.frac < 0n ? "-" : "";
        const absInt = rounded.int < 0n ? -rounded.int : rounded.int;

        if (precision === 0) {
            return `${sign}${absInt}`;
        }

        const absFrac = rounded.frac < 0n ? -rounded.frac : rounded.frac;
        const fracStr = absFrac.toString().padStart(precision, "0");
        return `${sign}${absInt}.${fracStr}`;
    }

    /**
     * Converts the Decimal to a native JavaScript number
     * @returns A number approximation (may lose precision)
     */
    toFloat(): number {
        return Number(this.toString());
    }

    /**
     * Converts to bigint by truncating the fractional part
     * @returns An bigint approximation (may lose precision)
     */
    toBigInt(): bigint {
        if (this._int >= 0n) return this._int;
        if (this._frac !== 0n) return this._int - 1n;
        return this._int;
    }

    /**
     * Returns the raw parts of the Decimal
     * @returns An object with int, frac, and scale
     */
    toParts(): { int: bigint; frac: bigint; scale: number } {
        return {
            int: this._int,
            frac: this._frac,
            scale: this._scale,
        };
    }

    /**
     * Converts to scientific notation string (e.g., "1.23e4")
     */
    toScientific(): string {
        if (this.isZero()) return "0e0";

        const negative = this.isNegative();
        const abs = negative ? this.neg() : this;
        const str = abs.toString();
        const [intPart, fracPart = ""] = str.split(".");
        const raw = (intPart + fracPart).replace(/^0+/, "");
        const firstSig = raw.search(/[1-9]/);
        if (firstSig === -1) return "0e0";

        let exponent: number;
        if (intPart !== "0") {
            exponent = intPart.length - 1;
        } else {
            let leading = 0;
            while (leading < fracPart.length && fracPart.charCodeAt(leading) === 48) leading++;
            exponent = -leading - 1;
        }

        let end = raw.length;
        while (end > 0 && raw.charCodeAt(end - 1) === 48) end--;
        const digits = raw.slice(0, end);
        const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits[0];
        return `${negative ? "-" : ""}${mantissa}e${exponent}`;
    }

    /**
     * Parses a number in scientific notation into a Decimal
     *
     * @param input The scientific notation string
     */
    static fromScientificNotation(input: string): Decimal {
        const trimmed = input.trim();

        if (!/^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/.test(trimmed)) {
            throw new InvalidDecimalError(`Invalid scientific notation: ${input}`);
        }

        const [baseStr, expStr] = trimmed.split(/[eE]/);
        const exp = Number.parseInt(expStr, 10);
        const negative = baseStr.startsWith("-");
        const [intPart, fracPart = ""] = baseStr.replace(/^[-+]/, "").split(".");

        const raw = intPart + fracPart;
        let start = 0;
        while (start < raw.length && raw.charCodeAt(start) === 48) start++;
        const digits = raw.slice(start) || "0";

        // The point's place among the digits that are kept: each leading zero dropped moves it
        // one place to the left, or `0.5e1` would read as 50
        const pointIndex = intPart.length - start;
        const newPointIndex = pointIndex + exp;

        let result: string;
        if (newPointIndex <= 0) {
            result = `0.${"0".repeat(-newPointIndex)}${digits}`;
        } else if (newPointIndex >= digits.length) {
            result = digits + "0".repeat(newPointIndex - digits.length);
        } else {
            result = `${digits.slice(0, newPointIndex)}.${digits.slice(newPointIndex)}`;
        }

        return new Decimal(negative ? `-${result}` : result);
    }

    private toBigIntWithScale(): { value: bigint; scale: number } {
        return {
            value: this._int * 10n ** BigInt(this._scale) + this._frac,
            scale: this._scale,
        };
    }
}
