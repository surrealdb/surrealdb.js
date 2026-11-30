/**
 * The 2.x tests of reading the `shaped` format (`packages/tests/surrealdb/unit/shaped.test.ts`)
 * that are the connection's, ported onto it. Each test keeps its 2.x name. The blocks are the
 * bytes the server writes (`blocks.ts`), not what the client's codec would make.
 *
 * The other three 2.x tests are of negotiating the subprotocol: which names the client offers,
 * and the fall back to the `cbor` ladder. The socket is the transport's, so they are the
 * transport's; the connection is told what the server picked, and reads `shaped` only with a
 * shaped codec (`connection.test.ts`, "shaped needs a shaped codec").
 */
import { describe, expect, test } from "bun:test";
import { type Chunk, type Connection, withConnection } from "@surrealdb/connection";
import { numbers, withItem } from "./blocks.ts";
import { codecs, Driver, options, query } from "./drive.ts";

const shaped = codecs.shaped;

const onShaped = (body: <Owner>(driver: Driver<Owner>) => void) => (): void =>
    withConnection(options(), <Owner>(connection: Connection<Owner>) => {
        const driver = new Driver(connection);
        driver.connect("shaped");
        expect(connection.format).toBe("shaped");
        body(driver);
    });

describe("negotiating shaped over WebSocket", () => {
    test(
        "a block in a response decodes to its rows",
        onShaped((driver) => {
            const id = driver.call({ method: "query", params: ["SELECT 1"] });
            const sent = driver.frameOf(id);
            driver.receive(
                withItem(
                    (value) => shaped.encode(value),
                    (marker) => ({ id: sent.id, result: marker }),
                    numbers([1n, 2n, 3n]),
                ),
            );
            expect(driver.outcomes.get(id)).toEqual({
                kind: "result",
                sent: true,
                value: [{ n: 1 }, { n: 2 }, { n: 3 }],
            });
        }),
    );

    test(
        "a shape announced in one stream frame holds for the frames after it",
        onShaped((driver) => {
            const id = driver.call(query, {
                stream: { requested: true, inTransaction: false, configured: true },
            });
            const sent = driver.frameOf(id);
            const frame = (result: unknown) => driver.respond({ id: sent.id, result });
            const rows = (block: Uint8Array) =>
                driver.receive(
                    withItem(
                        (value) => shaped.encode(value),
                        (marker) => ({
                            id: sent.id,
                            result: { stream: "rows", index: 0, values: marker },
                        }),
                        block,
                    ),
                );
            frame({ stream: "begin", statements: 1 });
            // The first frame announces the shape; the second names it and announces nothing,
            // which reads only because the scope of one stream outlives its frames.
            rows(numbers([1n, 2n]));
            rows(numbers([3n], false));
            frame({ stream: "finished", index: 0, time: "1ms", type: "other", single: false });
            frame({ stream: "end", results: 1, time: "1ms" });
            const chunks: Array<Chunk> = [];
            for (const command of driver.commands)
                if (command.kind === "chunk" && command.id === id) chunks.push(command.chunk);
            expect(
                chunks.map((chunk) => (chunk.kind === "rows" ? chunk.rows : chunk.kind)),
            ).toEqual([[{ n: 1 }, { n: 2 }], [{ n: 3 }], "finished"]);
            expect(driver.outcomes.get(id)).toMatchObject({ kind: "result" });
        }),
    );

    test(
        "a shape announced in one call's answer does not hold for another's",
        onShaped((driver) => {
            const first = driver.call(query);
            const second = driver.call(query);
            const answer = (id: string, block: Uint8Array) =>
                driver.receive(
                    withItem(
                        (value) => shaped.encode(value),
                        (marker) => ({ id, result: marker }),
                        block,
                    ),
                );
            answer(driver.frameOf(first).id, numbers([1n]));
            answer(driver.frameOf(second).id, numbers([2n], false));
            expect(driver.outcomes.get(first)).toMatchObject({ value: [{ n: 1 }] });
            expect(driver.outcomes.get(second)).toMatchObject({
                kind: "server-error",
                error: { source: "protocol", reason: "unreadable-frame" },
            });
        }),
    );

    test(
        "a response which carries no block is read as it always was",
        onShaped((driver) => {
            const id = driver.call({ method: "ping", params: [] });
            driver.respond({ id: driver.frameOf(id).id, result: { ok: true } });
            expect(driver.outcomes.get(id)).toEqual({
                kind: "result",
                sent: true,
                value: { ok: true },
            });
        }),
    );
});
