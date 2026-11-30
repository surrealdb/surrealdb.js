import { InvalidRecordIdError } from "../errors.ts";
import { isRecordIdNumber, isValidIdPart } from "../internal/validation.ts";
import { Range, type RecordIdValue, Uuid } from "../value/index.ts";
import type { Bound } from "./range.ts";
import { toSurrealqlString } from "./to-surql-string.ts";

/**
 * Set of reserved keywords in SurrealQL that cannot be used as bare identifiers.
 * Sourced from `surrealdb/core/src/syn/lexer/keywords.rs` (RESERVED_KEYWORD + EXPLAIN).
 */
const SURREAL_RESERVED_KEYWORDS = new Set([
    "alter",
    "begin",
    "break",
    "cancel",
    "commit",
    "continue",
    "create",
    "define",
    "delete",
    "for",
    "if",
    "info",
    "insert",
    "kill",
    "live",
    "option",
    "rebuild",
    "return",
    "relate",
    "remove",
    "select",
    "let",
    "show",
    "sleep",
    "throw",
    "update",
    "upsert",
    "use",
    "diff",
    "rand",
    "none",
    "null",
    "after",
    "before",
    "value",
    "by",
    "all",
    "true",
    "false",
    "where",
    "table",
    "tb",
    "sequence",
    "function",
    "explain",
]);

/**
 * Escape a given string to be used as a valid SurrealQL ident
 *
 * @param str - The string to escape
 * @returns Optionally escaped string
 */
export function escapeIdent(str: string): string {
    if (str === "") {
        return "⟨⟩";
    }
    // removed isOnlyNumbers() since this covers it
    const first = str.charCodeAt(0);
    if (first > 47 && first < 58) {
        return delimitIdent(str);
    }

    if (str === "NaN" || str === "Infinity") {
        return `⟨${str}⟩`;
    }

    if (SURREAL_RESERVED_KEYWORDS.has(str.toLowerCase())) {
        return delimitIdent(str);
    }

    let code: number;
    let i: number;
    let len: number;

    for (i = 0, len = str.length; i < len; i++) {
        code = str.charCodeAt(i);
        if (
            !(code > 47 && code < 58) && // numeric (0-9)
            !(code > 64 && code < 91) && // upper alpha (A-Z)
            !(code > 96 && code < 123) && // lower alpha (a-z)
            !(code === 95) // underscore (_)
        ) {
            return delimitIdent(str);
        }
    }

    return str;
}

/**
 * Surround an ident with delimiters, escaping the backslashes and delimiters inside it.
 *
 * Every supported SurrealDB version reads `\\` and `` \` `` inside a backtick ident, but
 * escapes inside `⟨⟩` differ: 2.1.0 to 2.1.3 read none, later 2.x versions read `\⟩`, and
 * 3.x rejects `\⟩`. An ident containing `\` or `⟩` is therefore surrounded with backticks.
 *
 * @param str - The ident to surround
 * @returns Surrounded ident
 */
function delimitIdent(str: string): string {
    if (!str.includes("\\") && !str.includes("⟩")) {
        return `⟨${str}⟩`;
    }

    return `\`${str.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
}

/**
 * Write a number as a record id key: an integer of `i64`, in digits, as the server reads it.
 *
 * No other number has a key's text. The server reads digits past `i64` as a string key, so they
 * would name a different record, and it refuses a fraction, `NaN` and the infinities; a number
 * of 1e21 or more would be written in exponent form, which it reads as an expression.
 *
 * @param num - The number to write
 * @returns The number's digits
 * @throws {InvalidRecordIdError} When the number is not an integer of `i64`
 */
export function escapeNumber(num: number | bigint): string {
    if (!isRecordIdNumber(num)) {
        throw new InvalidRecordIdError(
            `${num} cannot be a record id key: a number key is an integer from -2^63 to 2^63-1`,
        );
    }
    return BigInt(num).toString();
}

/**
 * Whether the server writes a string record id key without delimiters, as SurrealDB 3.3.4 does:
 * ASCII letters, digits and underscores with at least one letter, and not `NaN` or `Infinity`,
 * which it would read as numbers. A key of digits and underscores alone is delimited, as `1_000`
 * reads as a number.
 */
const SERVER_BARE_KEY = /^[0-9_]*[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Write a string record id key. It is left bare only where both the server and `escapeIdent`
 * leave it bare, so its text reads as this string key on every supported version. A keyword or a
 * key that begins with a digit is still delimited, as 2.x servers may read those otherwise.
 *
 * @param key - The key to write
 */
function escapeStringKey(key: string): string {
    const ident = escapeIdent(key);
    return ident === key && !SERVER_BARE_KEY.test(key) ? delimitIdent(key) : ident;
}

/**
 * Escape a record id value part, by the server's rule for a record id key
 *
 * @param id The record id value part
 * @returns The escaped record id value part
 * @throws {InvalidRecordIdError} When the part is a number that cannot be a key
 */
export function escapeIdPart(id: RecordIdValue): string {
    return id instanceof Uuid
        ? `u"${(id as unknown as Uuid).toString()}"`
        : typeof id === "string"
          ? escapeStringKey(id)
          : typeof id === "bigint" || typeof id === "number"
            ? escapeNumber(id)
            : toSurrealqlString(id);
}

/**
 * Escape a range bound value
 *
 * @param bound The range bound containing a value
 * @returns The escaped range bound
 */
export function escapeRangeBound<T>(bound: Bound<T>): string {
    if (bound === undefined) return "";
    const value = bound.value;

    if (isValidIdPart(value)) return escapeIdPart(value);
    if (value instanceof Range)
        return `(${toSurrealqlString(value as unknown as Range<unknown, unknown>)})`;
    return toSurrealqlString(value);
}
