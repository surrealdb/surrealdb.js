/**
 * Ported from 2.x `integration/escape.test.ts`. A name that `escapeIdent` delimits reaches the
 * server unchanged, as a table's name and as a record id's table and key.
 *
 * And, from upstream's change to that file (surrealdb/surrealdb.js#748), a record id's string key
 * written by the server's record key rule: each key and range bound reads back as the same record
 * and shows as the server shows it. Run on every server version CI lists, these are the proof of
 * decision 26 as amended for alpha.5: a key that begins with a digit, or is a keyword, is bare on
 * every supported version, but for a `d`, `s`, `u` or `r`, alone or after digits, which SurrealDB
 * before 3.0.0 misreads inside `r"…"`, as `toSurqlString` writes a record id (D49).
 */
import { expect } from "bun:test";
import {
    BoundExcluded,
    BoundIncluded,
    DateTime,
    escapeIdent,
    RecordId,
    RecordIdRange,
    StringRecordId,
    Surreal,
    Table,
    TextCodec,
    toSurqlString,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { run, suite } from "../harness.ts";
import { serverBefore } from "../server-version.ts";

const NAMES = [
    "ordinary_name",
    "entry:archive",
    "hello-world",
    "back\\slash",
    "trailing\\",
    "with⟩angle",
    "\\⟩",
    "tick`",
    "tick`and⟩angle",
    "⟨both⟩",
    "ünïcödé",
];

const tablesOf = (info: unknown): ReadonlyArray<string> =>
    typeof info === "object" &&
    info !== null &&
    "tables" in info &&
    typeof info.tables === "object" &&
    info.tables !== null
        ? Object.keys(info.tables)
        : [];

run(
    suite({
        name: "escapeIdent()",
        tests: [
            {
                name: "table names reach the server unchanged",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(
                        NAMES.map((name) => `DEFINE TABLE ${escapeIdent(name)};`).join("\n"),
                    );
                    const [info] = yield* db.query("INFO FOR DB");
                    expect([...tablesOf(info)].sort()).toEqual([...NAMES].sort());
                }),
            },
            {
                name: "a bound Table is a value, not the name in DEFINE TABLE",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const name of ["bound_name", "bound:archive"]) {
                        const defined = yield* Effect.exit(
                            db.query("DEFINE TABLE $name", { bindings: { name: new Table(name) } }),
                        );
                        expect(Exit.isFailure(defined)).toBe(true);
                        const [info] = yield* db.query("INFO FOR DB");
                        expect(tablesOf(info)).not.toContain(name);
                    }
                }),
            },
            {
                name: "record ids reach the server unchanged",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const name of NAMES) {
                        const id = new RecordId(name, name);
                        const [result] = yield* db.query(`RETURN ${id.toString()}`);
                        expect(result instanceof RecordId && result.equals(id)).toBe(true);
                    }
                }),
            },
        ],
    }),
);

// Keys where the record id key rule differs from the table name rule.
const KEYS = [
    "8pkgf59qqokxbqjtured",
    "1foo",
    "1abc",
    "1e10",
    "1E5",
    "8h",
    "1ms",
    "1dec",
    "1f",
    "0x10",
    "1_a",
    "select",
    "none",
    "NONE",
    "true",
    "123",
    "1_000",
    "_1",
    "NaN",
    "Infinity",
    "nan",
    "INFINITY",
];

/**
 * Keys the SDK delimits beyond the server's rule: a `d`, `s`, `u` or `r`, alone or after digits,
 * which SurrealDB before 3.0.0 takes inside `r"…"` for the prefix of a datetime, a string, a UUID
 * or a record id. The server shows them bare. 2.2.2 left the letter alone bare (D49).
 */
const MISREAD_IN_R_STRING = [
    "d",
    "s",
    "u",
    "r",
    "8d",
    "1d",
    "12d",
    "1s",
    "123s",
    "1u",
    "0u",
    "1r",
    "1_d",
];

/**
 * The SDK delimits with `⟨⟩`, and the server with backticks from 2.6 (with `⟨⟩` before), so
 * compare displays with the delimiters made the same.
 */
const normalise = (display: string): string => display.replace(/⟨([^⟩`\\]*)⟩/g, "`$1`");

/** What the server shows for a key: the SDK's text, but where the SDK delimits beyond its rule. */
const shownFor = (key: string, rendered: string): ReadonlyArray<string> =>
    MISREAD_IN_R_STRING.includes(key)
        ? [`t:${key}`]
        : // Before 2.6 the server shows the key `NaN` or `Infinity` bare, though it cannot read
          // that back.
          key === "NaN" || key === "Infinity"
          ? [normalise(rendered), `t:${key}`]
          : [normalise(rendered)];

run(
    suite({
        name: "record id keys",
        tests: [
            {
                name: "a compound key retains its record, date and strings in both record forms",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const date = new DateTime("2024-01-02T03:04:05.123456789Z");
                    const inner = new RecordId("entry", "1foo");
                    for (const id of [
                        new RecordId("reading", [inner, date, "2024-01-02", "entry:foo"]),
                        new RecordId("book entries", [
                            new RecordId("full name", "O'Brien"),
                            date,
                            "C:\\docs",
                        ]),
                        new RecordId("reading", { inner, date, name: 'Ada "AJ" Smith' }),
                    ]) {
                        const text = id.toString();
                        const [typed, fromId, fromText, literal] = yield* db.query(
                            `RETURN $id; RETURN $fromId; RETURN $fromText; RETURN ${toSurqlString(id)};`,
                            {
                                bindings: {
                                    id,
                                    fromId: new StringRecordId(id),
                                    fromText: new StringRecordId(text),
                                },
                            },
                        );
                        for (const value of [typed, fromId, fromText, literal]) {
                            expect(id.equals(value)).toBe(true);
                        }
                    }
                }),
            },
            {
                name: "render as the server displays them and parse back",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const key of [...KEYS, ...MISREAD_IN_R_STRING]) {
                        const id = new RecordId("t", key);
                        const [parsed, shown] = yield* db.query(
                            `RETURN ${id.toString()}; RETURN <string> $id;`,
                            { bindings: { id } },
                        );
                        expect([key, id.equals(parsed)]).toEqual([key, true]);
                        expect(shownFor(key, id.toString())).toContain(normalise(String(shown)));
                    }
                }),
            },
            {
                name: "range bounds render as the server displays them and parse back",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const ranges = [
                        new RecordIdRange("t", new BoundIncluded("1e10"), new BoundExcluded("8h")),
                        new RecordIdRange(
                            "t",
                            new BoundExcluded("select"),
                            new BoundIncluded("8pkgf59"),
                        ),
                        new RecordIdRange("t", undefined, new BoundIncluded("_1")),
                    ];
                    for (const range of ranges) {
                        const [parsed, shown] = yield* db.query(
                            `RETURN ${range.toString()}; RETURN <string> $range;`,
                            { bindings: { range } },
                        );
                        expect(range.equals(parsed)).toBe(true);
                        expect(normalise(String(shown))).toBe(normalise(range.toString()));
                    }
                }),
            },
            {
                name: "generated ids render as the server displays them and parse back",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    // About a quarter of generated ids start with a digit, which was the case
                    // that differed.
                    const [, pairs] = yield* db.query(
                        "INSERT INTO generated $rows; SELECT VALUE [id, <string> id] FROM generated",
                        {
                            bindings: {
                                rows: Array.from({ length: 40 }, (_, index) => ({ index })),
                            },
                        },
                    );
                    const ids: Array<RecordId> = [];
                    for (const pair of Array.isArray(pairs) ? pairs : []) {
                        const [id, shown] = Array.isArray(pair) ? pair : [];
                        if (!(id instanceof RecordId)) continue;
                        expect(normalise(id.toString())).toBe(normalise(String(shown)));
                        ids.push(id);
                    }
                    expect(ids.length).toBe(40);
                    const [parsed] = yield* db.query(`RETURN [${ids.join(", ")}]`);
                    expect(parsed).toEqual(ids);
                }),
            },
            {
                name: "a record id's SurrealQL, as toSurqlString writes it, reads back as the same record",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const key of [...KEYS, ...MISREAD_IN_R_STRING]) {
                        const id = new RecordId("t", key);
                        const [parsed] = yield* db.query(`RETURN ${toSurqlString(id)}`);
                        expect([key, id.equals(parsed)]).toEqual([key, true]);
                    }
                }),
            },
            {
                name: "the text parser reads a record id as the server reads it",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const text of [
                        "t:1abc",
                        "t:1e10",
                        "t:8d",
                        "t:select",
                        "t:1_000",
                        "t:1_",
                        "t:12_34",
                        "t:00123",
                        "t:123",
                        "t:1e10>..=8d",
                    ]) {
                        const [parsed] = yield* db.query(`RETURN ${text}`);
                        expect([text, parsed]).toEqual([text, TextCodec.parseValue(text)]);
                    }
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "record id keys on the server under test",
        // The version is the server binary's: the embedded engines carry their own.
        targets: ["ws", "http"],
        tests: [
            {
                name: "a d, s, u or r, alone or after digits, reads back bare, but inside r-strings only from 3.0.0",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    for (const key of MISREAD_IN_R_STRING) {
                        const id = new RecordId("t", key);
                        const [bare] = yield* db.query(`RETURN t:${key}`);
                        expect([key, id.equals(bare)]).toEqual([key, true]);
                        const inString = yield* Effect.exit(db.query(`RETURN r"t:${key}"`));
                        const readsBack = Exit.isSuccess(inString) && id.equals(inString.value[0]);
                        expect([key, readsBack]).toEqual([key, !serverBefore("3.0.0")]);
                    }
                }),
            },
        ],
    }),
);
