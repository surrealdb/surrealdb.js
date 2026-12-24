/**
 * Type tests of a record id's key (decision 26, defect D30). Nothing here runs.
 *
 * The server's number keys are integers of `i64`. A number literal whose text has a fraction or
 * an exponent can be no key, so it does not compile. What the type stops short of is refused by
 * the constructor when it runs: a number known only at run time, an integer literal past `i64`,
 * and a key given with explicit type arguments, which the compiler then does not infer.
 *
 * The cases are statements of one function, so that no declaration has to name the record id
 * class, which the package exports under its alias only.
 */
import { RecordId } from "../../../../sqon/src/index.ts";

declare const measured: number;
declare const counted: bigint;

export function keys(): void {
    // ---- What is allowed.

    new RecordId("person", 1);
    new RecordId("person", -3);
    new RecordId("person", 2n ** 62n);
    const known: RecordId<"person", number> = new RecordId("person", 7);
    void known;
    new RecordId("person", measured);
    new RecordId("person", counted);
    new RecordId("person", "1.5");
    new RecordId("person", [1.5, "a"]);
    new RecordId<RecordId<"person", number>>("person", 2);

    // ---- A number literal that no key can be.

    // @ts-expect-error a fraction is no record id key
    new RecordId("person", 1.5);

    // @ts-expect-error a number written in exponent form is no record id key
    new RecordId("person", 1e21);

    // @ts-expect-error a negative fraction is no record id key
    new RecordId("person", -0.25);
}
