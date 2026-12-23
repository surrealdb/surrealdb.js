import { InvalidRecordIdError } from "../errors.ts";
import { isRecordIdNumber, isValidIdPart } from "../internal/validation.ts";
import { Range } from "../value/range.ts";
import type { RecordIdValue } from "../value/record-id.ts";
import { Uuid } from "../value/uuid.ts";
import type { Bound } from "./range.ts";
import { keyComponent, toSurrealqlString } from "./to-surql-string.ts";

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
 * A key that 2.x servers misread inside `r"…"`: one lower-case `d`, `s`, `u` or `r`, alone or
 * after a run of digits and underscores that begins with a digit. SurrealDB 2.2.7, 2.3.7 and
 * 2.7.0 lex the text of `r"t:1d"` with the rest of the query, and take the letter and the closing
 * quote for the prefix of a datetime, a string, a UUID or a record id: `r"t:d"` and `r"t:1d"` are
 * refused, and `r"t:1s"` reads as `t:1`. `toSurqlString` writes a record id as `r"…"`, so such a
 * key stays delimited. Bare, outside a string, every supported version reads it as the string key.
 */
const MISREAD_IN_R_STRING = /^(?:[0-9][0-9_]*)?[dsur]$/;

/**
 * Escape a string record id key, the part after the `:`.
 *
 * A key follows the server's `EscapeRidKey` rule, which is looser than the table name rule in
 * {@link escapeIdent}. A key may start with a digit or be a reserved keyword: the server reads
 * `t:8pkgf59qqokxbqjtured`, `t:1e10` and `t:select` as string keys, and shows them bare. About a
 * quarter of the ids the server generates start with a digit.
 *
 * A key is delimited only when it is empty, has a character outside `[A-Za-z0-9_]`, has only
 * digits and underscores (`123` reads as a number), or is exactly `NaN` or `Infinity` (these read
 * as float constants); and, beyond the server's rule, when it is one of the keys of
 * {@link MISREAD_IN_R_STRING}, which 2.x servers misread inside `r"…"`.
 *
 * @param str - The key to escape
 * @returns Optionally escaped key
 */
function escapeRidKey(str: string): string {
    if (str === "" || str === "NaN" || str === "Infinity") {
        return delimitIdent(str);
    }

    let hasLetter = false;

    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if ((code > 64 && code < 91) || (code > 96 && code < 123)) {
            hasLetter = true;
        } else if (!(code > 47 && code < 58) && code !== 95) {
            return delimitIdent(str);
        }
    }

    return hasLetter && !MISREAD_IN_R_STRING.test(str) ? str : delimitIdent(str);
}

/**
 * Escape a record id value part, by the server's rule for a record id key
 *
 * A string key follows the server's record id key rule, not the table name rule of
 * {@link escapeIdent}, so `8pkgf59qqokxbqjtured` and `select` stay bare and `_1` is delimited.
 *
 * @param id The record id value part
 * @returns The escaped record id value part
 * @throws {InvalidRecordIdError} When the part is a number that cannot be a key
 */
export function escapeIdPart(id: RecordIdValue): string {
    return id instanceof Uuid
        ? `u"${(id as unknown as Uuid).toString()}"`
        : typeof id === "string"
          ? escapeRidKey(id)
          : typeof id === "bigint" || typeof id === "number"
            ? escapeNumber(id)
            : keyComponent(id);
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
