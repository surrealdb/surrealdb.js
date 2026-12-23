/**
 * A producer of typed statements with no Effect dependency (decision 11). It imports only types
 * from the SDK, and its values are plain records, so its JavaScript loads nothing of Effect or of
 * the SDK. A query builder or a module generated from a `.surql` file is such a producer.
 */
import type { Connection, Err, Ok, Statement } from "@surrealdb/effect";

interface NotFound {
    readonly _tag: "NotFound";
    readonly id: string;
}

/** A statement written by hand, as a generator would write it. */
export const personAge: Statement<
    [id: string],
    Ok<{ readonly id: string }>,
    Ok<number> | Err<NotFound>,
    false
> = {
    "~surrealdb/statement": 1,
    text: "SELECT VALUE age FROM ONLY type::record('person', $id)",
    bind: (id: string) => ({ ok: true, value: { id } }),
    decode: (results: ReadonlyArray<unknown>) => {
        const [age] = results;
        return typeof age === "number"
            ? { ok: true, value: age }
            : { ok: false, error: { _tag: "NotFound", id: String(age) } };
    },
    classify: false,
};

declare const db: Connection;
export const age = db.execute(personAge, "ada");

// @ts-expect-error the producer's statement takes its own arguments
export const wrongArgument = db.execute(personAge, 36);

export const lyingRecord: Statement<[], Ok<Readonly<Record<string, never>>>, Ok<number>, false> = {
    ...personAge,
    bind: () => ({ ok: true, value: {} }),
    // @ts-expect-error a hand-written record cannot claim a success of another type
    decode: () => ({ ok: true, value: "36" }),
};
