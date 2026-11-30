/**
 * The shape scopes of `shaped` over WebSocket (row of 2.x's `unit/shaped.test.ts` in
 * `v3/PARITY.md`): each stream has its own, so a shape one stream announced does not hold for
 * another open beside it, as a shape of one call's answer does not hold for another's
 * (`unit/machine/shaped.test.ts`). A block of the second stream that names the first's shape
 * without announcing it is not read as rows.
 */
import { describe, expect, test } from "bun:test";
import { type Chunk, type Connection, withConnection } from "@surrealdb/connection";
import { numbers, withItem } from "../machine/blocks.ts";
import { codecs, Driver, options, query } from "../machine/drive.ts";

const shaped = codecs.shaped;

describe("the shape scopes of two streams", () => {
    test("a shape announced by one stream does not hold for another beside it", () =>
        withConnection(options(), <Owner>(connection: Connection<Owner>) => {
            const driver = new Driver(connection);
            driver.connect("shaped");
            expect(connection.format).toBe("shaped");
            const stream = { requested: true, inTransaction: false, configured: true };
            const first = driver.call(query, { stream });
            const second = driver.call(query, { stream });
            const rows = (wire: string, block: Uint8Array) =>
                driver.receive(
                    withItem(
                        (value) => shaped.encode(value),
                        (marker) => ({
                            id: wire,
                            result: { stream: "rows", index: 0, values: marker },
                        }),
                        block,
                    ),
                );
            const a = driver.frameOf(first).id;
            const b = driver.frameOf(second).id;
            driver.respond({ id: a, result: { stream: "begin", statements: 1 } });
            driver.respond({ id: b, result: { stream: "begin", statements: 1 } });
            rows(a, numbers([1n]));
            rows(b, numbers([2n], false));
            const rowsOf = (id: typeof first) => {
                const read: Array<unknown> = [];
                for (const command of driver.commands) {
                    const chunk: Chunk | undefined =
                        command.kind === "chunk" && command.id === id ? command.chunk : undefined;
                    if (chunk?.kind === "rows") read.push(...chunk.rows);
                }
                return read;
            };
            expect(rowsOf(first)).toEqual([{ n: 1 }]);
            expect(rowsOf(second)).toEqual([]);
        }));
});
