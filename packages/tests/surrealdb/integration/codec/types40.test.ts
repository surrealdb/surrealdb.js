/**
 * Ported from 2.x `integration/codec/types40.test.ts`: the types SurrealDB 4.0 shares with SQL
 * are read from their literals, sent with their kinds, and read at their infinities; and the
 * `pgsql` and `mysql` methods run their dialect's text. Each case runs over WebSocket and over
 * HTTP, where 2.x ran it on its one remote target, and on a server from 4.0.0 on.
 *
 * A 4.0.0 server names the type of an untyped column `null` (`"type": { "name": null, "oid": 0 }`),
 * which the reader of a SQL answer (`Sql.ts`) keeps, as 2.2.2 passed it on.
 */
import { describe, expect } from "bun:test";
import {
    BigDecimal,
    Interval,
    PlainDate,
    PlainTime,
    Regex,
    Surreal,
    Timestamp,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import { testOn, types40 } from "../server-version.ts";
import { codecServer, over, transports } from "./server.ts";

const { client } = codecServer(transports.length * 2);

const VALUES = [
    new PlainDate("2024-01-15"),
    new PlainTime("12:34:56.5"),
    new Timestamp("2024-01-15T12:34:56.123456789"),
    new Interval({ months: 14, days: 3, micros: 3_723_500_000n }),
    new BigDecimal("12345678901234567890123456789012345.5"),
    new Regex("^a+$"),
];

const at = (values: unknown, index: number): unknown =>
    Array.isArray(values) ? values[index] : undefined;

/** The 4.0 cases, registered as not run on an older server, with the gate's reason. */
const on40 = testOn(types40);

transports.forEach((transport, index) => {
    // Two databases for each transport: the types, and the SQL dialects.
    const types = index * 2 + 1;
    const dialects = index * 2 + 2;

    describe(`the types SurrealDB 4.0 shares with SQL, over ${transport}`, () => {
        on40("are read from the literals that name them", async () => {
            const [values] = await over(
                client(transport, types),
                Effect.flatMap(Surreal, (db) =>
                    db.query(
                        'RETURN [pd"2024-01-15", pt"12:34:56.5", ts"2024-01-15T12:34:56.123456789", ivl"P1Y2M3DT1H2M3.5S", 12345678901234567890123456789012345.5bigdec, /^a+$/]',
                    ),
                ),
            );
            expect(Array.isArray(values) ? values : []).toHaveLength(VALUES.length);
            for (const [i, value] of VALUES.entries()) {
                expect([i, value.equals(at(values, i))]).toEqual([i, true]);
            }
        });

        on40("are sent with their kinds", async () => {
            const [kinds, values] = await over(
                client(transport, types),
                Effect.flatMap(Surreal, (db) =>
                    db.query("RETURN $values.map(|$v| type::of($v)); RETURN $values", {
                        bindings: { values: VALUES },
                    }),
                ),
            );
            expect(kinds).toEqual(["date", "time", "timestamp", "interval", "bigdecimal", "regex"]);
            for (const [i, value] of VALUES.entries()) {
                expect([i, value.equals(at(values, i))]).toEqual([i, true]);
            }
        });

        on40("read their infinities", async () => {
            const [values] = await over(
                client(transport, types),
                Effect.flatMap(Surreal, (db) =>
                    db.query('RETURN [pd"infinity", pd"-infinity", ts"infinity"]'),
                ),
            );
            expect(at(values, 0)).toEqual(PlainDate.INFINITY);
            expect(at(values, 1)).toEqual(PlainDate.NEG_INFINITY);
            const infinity = at(values, 2);
            expect(infinity instanceof Timestamp && infinity.equals(Timestamp.INFINITY)).toBe(true);
        });
    });

    describe(`pgsql() and mysql(), over ${transport}`, () => {
        on40("report a failing statement with its SQLSTATE, and still succeed", async () => {
            const result = await over(
                client(transport, dialects),
                Effect.flatMap(Surreal, (db) => db.pgsql("SELEC 1")),
            );
            const [statement] = result.statements;
            expect(statement?.status).toBe("ERR");
            expect(statement?.status === "ERR" && statement.error.sqlstate).toBe("42601");
        });

        on40("run PostgreSQL with positional parameters", async () => {
            const result = await over(
                client(transport, dialects),
                Effect.flatMap(Surreal, (db) =>
                    Effect.andThen(
                        db.query("CREATE person:tobie SET name = 'Tobie', age = 30"),
                        db.pgsql("SELECT name FROM person WHERE age > $1", {
                            variables: { _1: 18 },
                        }),
                    ),
                ),
            );
            const [statement] = result.statements;
            expect(statement?.status).toBe("OK");
            expect(statement?.status === "OK" && statement.rows).toEqual([{ name: "Tobie" }]);
            expect(result.transaction.status).toBe("idle");
        });

        on40("run MySQL with rows as arrays", async () => {
            const result = await over(
                client(transport, dialects),
                Effect.flatMap(Surreal, (db) =>
                    Effect.andThen(
                        db.query("CREATE person:jaime SET name = 'Jaime'"),
                        db.mysql("SELECT name FROM person WHERE name = ?", {
                            variables: { _1: "Jaime" },
                            rowMode: "array",
                        }),
                    ),
                ),
            );
            const [statement] = result.statements;
            expect(statement?.status === "OK" && statement.rows).toEqual([["Jaime"]]);
        });
    });
});
