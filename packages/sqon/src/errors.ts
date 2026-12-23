/**
 * The base error class for all SQON errors.
 */
export class SqonError extends Error {}

/**
 * Thrown when a parsed date or datetime is invalid
 */
export class InvalidDateError extends SqonError {
    override name = "InvalidDateError";

    constructor(dateOrMessage: Date | string) {
        if (typeof dateOrMessage === "string") {
            super(dateOrMessage);
        } else {
            super(`The provided date is invalid: ${dateOrMessage}`);
        }
    }
}

/**
 * Thrown when a RecordId or RecordIdRange is constructed with invalid parts
 */
export class InvalidRecordIdError extends SqonError {
    override name = "InvalidRecordIdError";
}

/**
 * Thrown when a Duration string cannot be parsed or a duration operation is invalid
 */
export class InvalidDurationError extends SqonError {
    override name = "InvalidDurationError";
}

/**
 * Thrown when a Decimal operation fails (division by zero, invalid input, etc.)
 */
export class InvalidDecimalError extends SqonError {
    override name = "InvalidDecimalError";
}

/**
 * Thrown when a number does not fit the kind it is made or sent as: a sized number out of its
 * range, an integer past the signed 64-bit range of a SurrealDB `int`, or CBOR which gives a
 * number the wrong kind of content
 */
export class InvalidNumberError extends SqonError {
    override name = "InvalidNumberError";
}

/**
 * Thrown when a Table or StringRecordId is constructed with an invalid value
 */
export class InvalidTableError extends SqonError {
    override name = "InvalidTableError";
}

/**
 * Thrown when a SQON text value cannot be parsed
 */
export class TextParseError extends SqonError {
    override name = "TextParseError";

    /** The zero-based character offset at which parsing failed */
    readonly offset: number;

    constructor(message: string, offset: number) {
        super(`${message} (at offset ${offset})`);
        this.offset = offset;
    }
}

/**
 * Thrown when shaped frame bytes cannot be read: a block whose version this decoder does not
 * know, a shape which breaks the wire rules or passes a limit, or a row which does not fit the
 * shape it names. The decoder refuses such bytes rather than reading past them.
 */
export class ShapedFrameError extends SqonError {
    override name = "ShapedFrameError";

    constructor(message: string) {
        super(`Invalid shaped frame: ${message}`);
    }
}

/**
 * Thrown when a regex value is constructed from something other than a pattern
 */
export class InvalidRegexError extends SqonError {
    override name = "InvalidRegexError";
}

/**
 * Thrown when a codec is asked to write a value its format cannot carry, or reads a tag its
 * format does not have
 */
export class UnsupportedValueError extends SqonError {
    override name = "UnsupportedValueError";
}

/**
 * The rules of the strict wire check, one name for each kind of value the wire cannot carry.
 * The list is the one source: the type, the messages and the tests are all read from it.
 */
export const wireRejections = [
    "map",
    "instance",
    "symbol",
    "function",
    "symbol-key",
    "cycle",
    "lone-surrogate",
    "out-of-range",
    "non-finite",
] as const;

/** A rule of the strict wire check */
export type WireRejection = (typeof wireRejections)[number];

/**
 * The rules that only the JSON codec has: CBOR carries these values, and JSON text has no form
 * for them. Every other rule holds for every codec.
 */
export const jsonOnlyWireRejections = ["non-finite"] as const satisfies readonly WireRejection[];

/** A rule that only the JSON codec has */
export type JsonOnlyWireRejection = (typeof jsonOnlyWireRejections)[number];

/** The steps from the value given to a codec to one inside it: indices and keys */
export type WirePath = readonly (string | number)[];

const WIRE_MESSAGES = {
    map: "a Map, which has no form on the wire: send a plain object",
    instance: "an instance of a class that is not a SurrealDB value",
    symbol: "a symbol",
    function: "a function",
    "symbol-key": "an object with a symbol key, which the wire would drop",
    cycle: "a value that contains itself",
    "lone-surrogate": "text with a lone surrogate, which UTF-8 cannot carry",
    "out-of-range": "a datetime outside the years -262143 to 262142, which the server holds",
    "non-finite": "NaN or an infinite number, which JSON has no form for",
} as const satisfies { readonly [Reason in WireRejection]: string };

/** `path` as an accessor from the root, `$`: `$.people[2]["first name"]` */
function renderWirePath(path: WirePath): string {
    let out = "$";
    for (const step of path) {
        out +=
            typeof step === "number"
                ? `[${step}]`
                : /^[A-Za-z_$][\w$]*$/.test(step)
                  ? `.${step}`
                  : `[${JSON.stringify(step)}]`;
    }
    return out;
}

/**
 * Thrown before anything is written, when a value holds something the wire cannot represent.
 * `reason` names the rule and `path` leads from the value given to the codec to the offending
 * one. Nothing of the value has been sent.
 */
export class WireValueError extends UnsupportedValueError {
    override name = "WireValueError";

    /** The rule the value broke */
    readonly reason: WireRejection;

    /** The steps from the value given to the codec to the one that broke it */
    readonly path: WirePath;

    /** What the value was, where the rule alone does not say: a class's name, a symbol's */
    readonly detail: string | undefined;

    /** The path as an accessor from the root, `$`: `$.people[2]["first name"]` */
    get at(): string {
        return renderWirePath(this.path);
    }

    constructor(reason: WireRejection, path: WirePath, detail?: string) {
        super(
            `Cannot send ${WIRE_MESSAGES[reason]}${detail === undefined ? "" : ` (${detail})`} at ${renderWirePath(path)}`,
        );
        this.reason = reason;
        this.path = Object.freeze([...path]);
        this.detail = detail;
    }
}
