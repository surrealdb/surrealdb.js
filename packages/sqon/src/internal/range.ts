import { type Bound, BoundExcluded, BoundIncluded } from "../utils/range.ts";
import { hasSymbol, RANGE_SYMBOL } from "../utils/symbols.ts";
import { toSurrealqlString } from "../utils/to-surql-string.ts";

export function getRangeJoin(beg: Bound<unknown>, end: Bound<unknown>): string {
    let output = "";
    if (beg instanceof BoundExcluded) output += ">";
    output += "..";
    if (end instanceof BoundIncluded) output += "=";
    return output;
}

/**
 * A bound of a value range, written as the value it holds.
 *
 * A record id range's bounds are keys, where `a` is the key `a`. A value range's bounds are
 * values, where `a` is the field `a`: SurrealDB 3.3.4 reads `..z` as `..NONE`. So text is
 * written as a string, `s"z"`, and every other bound as `toSurqlString` writes it. A bound
 * that is itself a range is put in parentheses, so that its `..` is not read as this one's.
 */
export function valueBound(bound: Bound<unknown>): string {
    if (bound === undefined) return "";
    const text = toSurrealqlString(bound.value);
    return hasSymbol(bound.value, RANGE_SYMBOL) ? `(${text})` : text;
}
