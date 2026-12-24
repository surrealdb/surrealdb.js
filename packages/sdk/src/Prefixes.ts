/**
 * The string prefixes of 2.2.2 (`utils/string-prefixes.ts`), kept by ruling 8 of the second
 * review, each with its defect fixed (D36):
 *
 * - `` s`...` ``: the text, each value written where it stands. 2.2.2 dropped a `null` or an
 *   `undefined` without a word; here a value is text, a number, a bigint or a boolean, so one that
 *   is not does not compile.
 * - `` d`...` ``, `` r`...` `` and `` u`...` ``: a `DateTime`, a `StringRecordId` and a `Uuid` of
 *   that text. 2.2.2 handed `s` their values as one array, so `` d`${year}-${month}-${day}` ``
 *   wrote all three into the first slot and left the others empty; here each value goes in its own
 *   slot, as `s` writes it.
 *
 * Each makes a value of the values package, whose constructor reads the text as 2.2.2's did.
 * Nothing is sent.
 */
import { DateTime, StringRecordId, Uuid } from "@surrealdb/sqon";

/** What a prefix writes into its text: what a template literal writes as the value itself. */
export type PrefixValue = string | number | bigint | boolean;

/** The text of a template, each value written where it stands. */
export const s = (strings: TemplateStringsArray, ...values: ReadonlyArray<PrefixValue>): string =>
    strings.reduce(
        (text, part, index) =>
            index < values.length ? `${text}${part}${String(values[index])}` : `${text}${part}`,
        "",
    );

/** A `DateTime` of the template's text. */
export const d = (strings: TemplateStringsArray, ...values: ReadonlyArray<PrefixValue>): DateTime =>
    new DateTime(s(strings, ...values));

/** A `StringRecordId` of the template's text. */
export const r = (
    strings: TemplateStringsArray,
    ...values: ReadonlyArray<PrefixValue>
): StringRecordId => new StringRecordId(s(strings, ...values));

/** A `Uuid` of the template's text. */
export const u = (strings: TemplateStringsArray, ...values: ReadonlyArray<PrefixValue>): Uuid =>
    new Uuid(s(strings, ...values));
