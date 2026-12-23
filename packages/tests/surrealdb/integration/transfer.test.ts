/**
 * Ported from 2.2.2's `integration/import.test.ts` and `integration/export.test.ts`: `import`,
 * `export` and `exportModel` against the server, over the transports that grant
 * `Capability.Transfer` and `Capability.Endpoints`, WebSocket and HTTP. 2.2.2 compared each export with a snapshot; here
 * each says what it holds and what it leaves out, so one test reads the same on every server.
 */

import { expect } from "bun:test";
import {
    deliveryOf,
    Namespace,
    Surreal,
    SurrealAlreadyExistsError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealImportError,
    SurrealThrownError,
    SurrealTimeoutError,
    SurrealUnsupportedFeatureError,
    type TransferProgress,
} from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { joinBytes } from "../runtime/suites/bytes.ts";
import { remoteTargets, run, suite } from "./harness.ts";
import { inPage } from "./harness-host.ts";
import { serverBefore } from "./server-version.ts";

const encoder = new TextEncoder();

/** The records and the function 2.2.2's export tests defined first. */
const exportData = Effect.gen(function* () {
    const db = yield* Surreal;
    yield* db.query(`
        CREATE foo:1 CONTENT { hello: "world" };
        CREATE bar:1 CONTENT { hello: "world" };
        DEFINE FUNCTION fn::foo() { RETURN "bar"; };
    `);
});

/** The ids of a table's records, in order. The table is one of this file's own names. */
const idsOf = (table: "trip" | "dup" | "refused" | "foo" | "slow" | "round") =>
    Effect.gen(function* () {
        const db = yield* Surreal;
        const answers = yield* db.query(
            `RETURN array::sort((SELECT VALUE record::id(id) FROM ${table}))`,
        );
        return answers[0];
    });

/** The failure of an effect, as a value: what it failed with, or `undefined`. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.match(effect, { onFailure: (error) => error, onSuccess: () => undefined });

run(
    suite({
        name: "import",
        needs: ["endpoints", "transfer"],
        targets: remoteTargets,
        tests: [
            {
                name: "basic",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import(`
                        OPTION IMPORT;
                        CREATE foo:1 CONTENT { hello: "world" };
                    `);
                    const [records] = yield* db.query("SELECT * FROM foo");
                    expect(records).toMatchObject([{ hello: "world" }]);
                }),
            },
            {
                name: "a bounded byte upload on HTTP/1.1 after checking the page's stream restriction",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE trip SCHEMALESS");
                    const bytes = encoder.encode("OPTION IMPORT;\nCREATE trip:7;");
                    if (inPage) {
                        // A transport error alone cannot establish whether the request ran.
                        const error = yield* failureOf(db.import(new Blob([bytes]).stream()));
                        expect(error).toBeInstanceOf(SurrealEndpointTerminatedError);
                        if (error instanceof SurrealEndpointTerminatedError)
                            expect(deliveryOf(error)).toBe("outcome-unknown");
                        expect(yield* idsOf("trip")).toEqual([]);
                    }
                    yield* db.import(bytes);
                    expect(yield* idsOf("trip")).toEqual([7]);
                }),
            },
            {
                uploadStream: true,
                name: "streamed import",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const stream = new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(encoder.encode("OPTION IMPORT;\n"));
                            controller.enqueue(
                                encoder.encode("CREATE trip:1 CONTENT { msg: 'hello' };"),
                            );
                            controller.enqueue(
                                encoder.encode("CREATE trip:2 CONTENT { msg: 'world' };"),
                            );
                            controller.close();
                        },
                    });
                    yield* db.import(stream);
                    expect(yield* idsOf("trip")).toEqual([1, 2]);
                }),
            },
            {
                name: "blob import",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import(
                        new Blob(["OPTION IMPORT;\nCREATE trip:1 CONTENT { msg: 'hello' };"]),
                    );
                    expect(yield* idsOf("trip")).toEqual([1]);
                }),
            },
            {
                name: "reports the progress of its upload",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const statements = Array.from(
                        { length: 2000 },
                        (_, i) => `CREATE progress:${i} CONTENT { n: ${i} };`,
                    );
                    const text = `OPTION IMPORT;\n${statements.join("\n")}`;
                    const size = encoder.encode(text).byteLength;
                    const events: Array<TransferProgress> = [];
                    yield* db.import(text, { progress: (progress) => events.push(progress) });
                    expect(events.length).toBeGreaterThan(0);
                    expect(events.at(-1)).toEqual({ loaded: size, total: size });
                    const [count] = yield* db.query("count(SELECT * FROM progress)");
                    expect(count).toBe(2000);
                }),
            },
            {
                name: "rejects with the statements which failed",
                server: {
                    from: "3.1.0",
                    reason: "an older server answers an import with every statement's result and 200, which 2.2.2 left unread",
                },
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(
                        db.import(
                            "OPTION IMPORT;\nCREATE dup:1;\nCREATE dup:1;\nTHROW 'boom';\nCREATE dup:2;",
                        ),
                    );
                    expect(error).toBeInstanceOf(SurrealImportError);
                    if (!(error instanceof SurrealImportError)) return;
                    expect(error.failed).toBe(2);
                    expect(error.failures[0]).toBeInstanceOf(SurrealAlreadyExistsError);
                    expect(error.failures[1]).toBeInstanceOf(SurrealThrownError);
                    // The import is not transactional: the statements around the failures applied.
                    expect(yield* idsOf("dup")).toEqual([1, 2]);
                }),
            },
            {
                name: "an import without OPTION IMPORT first is refused, and nothing is applied",
                server: {
                    from: "3.3.0",
                    reason: "an older server runs an import that does not begin with OPTION IMPORT",
                },
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE TABLE refused");
                    const error = yield* failureOf(db.import("CREATE refused:1;"));
                    expect(error).toBeInstanceOf(SurrealHttpError);
                    expect(error instanceof SurrealHttpError ? error.status : 0).toBe(400);
                    expect(yield* idsOf("refused")).toEqual([]);
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "export",
        needs: ["endpoints", "transfer"],
        targets: remoteTargets,
        tests: [
            {
                name: "a namespace no HTTP header can carry is refused unsent, naming the header",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("DEFINE NAMESPACE IF NOT EXISTS `名前`");
                    yield* db.use({ namespace: Namespace("名前") });
                    const error = yield* failureOf(db.export());
                    expect(error).toBeInstanceOf(SurrealEncodeError);
                    expect(error instanceof SurrealEncodeError ? error.path : "").toBe(
                        "headers.Surreal-NS",
                    );
                }),
            },
            {
                name: "basic",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const text = yield* db.export();
                    expect(text).toContain("foo:1");
                    expect(text).toContain("bar:1");
                    expect(text).toContain("fn::foo");
                }),
            },
            {
                name: "filter tables",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const text = yield* db.export({ tables: ["foo"] });
                    expect(text).toContain("foo:1");
                    expect(text).not.toContain("bar:1");
                }),
            },
            {
                name: "filter functions",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const text = yield* db.export({ functions: true, tables: false });
                    expect(text).toContain("fn::foo");
                    expect(text).not.toContain("foo:1");
                    expect(text).not.toContain("bar:1");
                }),
            },
            {
                name: "functions turned off leaves the functions out, and the records in",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const text = yield* db.export({ functions: false });
                    expect(text).not.toContain("fn::foo");
                    expect(text).toContain("foo:1");
                }),
            },
            {
                name: "reports the progress of its download",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const events: Array<TransferProgress> = [];
                    const text = yield* db.export({
                        progress: (progress) => events.push(progress),
                    });
                    expect(events.length).toBeGreaterThan(0);
                    expect(events.at(-1)?.loaded).toBe(encoder.encode(text).byteLength);
                }),
            },
            {
                name: "response export",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const chunks = yield* Stream.runCollect(db.exportStream());
                    const text = new TextDecoder().decode(
                        Uint8Array.from(chunks.flatMap((chunk) => [...chunk])),
                    );
                    expect(text).toBe(yield* db.export());
                }),
            },
            {
                name: "an export imports back into an empty database",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* exportData;
                    const text = yield* db.export();
                    yield* db.query("REMOVE TABLE foo; REMOVE TABLE bar; REMOVE FUNCTION fn::foo");
                    yield* db.import(text);
                    expect(yield* idsOf("foo")).toEqual([1]);
                    const [answer] = yield* db.query("RETURN fn::foo()");
                    expect(answer).toBe("bar");
                }),
            },
            {
                name: "a model that does not exist is refused with the server's status; from 4.0, which has no SurrealML, before anything is sent",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(
                        db.exportModel({ name: "missing", version: "1.0.0" }),
                    );
                    expect(error).toBeInstanceOf(
                        serverBefore("4.0.0") ? SurrealHttpError : SurrealUnsupportedFeatureError,
                    );
                }),
            },
        ],
    }),
);

/** A stream that sends its first chunk at once and the rest only after `delay`, if pulled. */
const slowStream = (delay: number) => {
    const told: { cancelled: boolean } = { cancelled: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode("OPTION IMPORT;\nCREATE slow:1;\n"));
            timer = setTimeout(() => {
                try {
                    controller.enqueue(encoder.encode("CREATE slow:2;\n"));
                    controller.close();
                } catch {
                    // Cancelled before the rest came.
                }
            }, delay);
        },
        cancel() {
            told.cancelled = true;
            clearTimeout(timer);
        },
    });
    return { stream, told };
};

run(
    suite({
        name: "abort-import-export",
        needs: ["endpoints", "transfer"],
        targets: remoteTargets,
        tests: [
            {
                uploadStream: true,
                name: "a stream which is being uploaded is cancelled when the import is interrupted",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { stream, told } = slowStream(60_000);
                    const fiber = yield* Effect.forkChild(db.import(stream));
                    yield* Effect.sleep("200 millis");
                    yield* Fiber.interrupt(fiber);
                    // The pipe cancels the source as its abort settles, a turn of the loop later.
                    yield* Effect.sleep("100 millis");
                    expect(told.cancelled).toBe(true);
                }),
            },
            {
                uploadStream: true,
                name: "a limit of withRequestTimeout ends a slow upload as a timeout, and releases the stream",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { stream, told } = slowStream(60_000);
                    const error = yield* failureOf(
                        db.import(stream).pipe(Surreal.withRequestTimeout("300 millis")),
                    );
                    expect(error).toBeInstanceOf(SurrealTimeoutError);
                    yield* Effect.sleep("100 millis");
                    expect(told.cancelled).toBe(true);
                }),
            },
            {
                uploadStream: true,
                name: "a slow upload is not cut short when no limit is given",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const { stream } = slowStream(300);
                    yield* db.import(stream);
                    expect(yield* idsOf("slow")).toEqual([1, 2]);
                }),
            },
            {
                name: "an export interrupted before it is requested does not reach the server",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const fiber = yield* Effect.forkChild(
                        Effect.andThen(Effect.sleep("1 second"), db.export()),
                    );
                    yield* Fiber.interrupt(fiber);
                    const exit = yield* Fiber.await(fiber);
                    expect(exit._tag).toBe("Failure");
                }),
            },
        ],
    }),
);

run(
    suite({
        name: "import and export on an embedded engine",
        needs: ["transfer"],
        targets: ["node", "wasm"],
        tests: [
            {
                name: "an import through the engine's own function is applied",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.import("OPTION IMPORT;\nCREATE trip:1 CONTENT { msg: 'hello' };");
                    yield* db.import(
                        new Blob(["OPTION IMPORT;\nCREATE trip:2 CONTENT { msg: 'world' };"]),
                    );
                    yield* db.import(
                        new Blob(["OPTION IMPORT;\nCREATE trip:3 CONTENT { msg: '!' };"]).stream(),
                    );
                    expect(yield* idsOf("trip")).toEqual([1, 2, 3]);
                }),
            },
            {
                name: "an export through the engine's own function holds the records",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query("CREATE engine_export:1 CONTENT { kept: 'yes' }");
                    const all = yield* db.export();
                    expect(all).toContain("engine_export");
                    const none = yield* db.export({ records: false });
                    expect(none).not.toContain("kept");
                    const chunks = yield* Stream.runCollect(db.exportStream());
                    expect(new TextDecoder().decode(joinBytes([...chunks]))).toBe(all);
                }),
            },
            {
                name: "what the engine exports imports again into an empty database",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    yield* db.query(
                        "CREATE round:1 CONTENT { n: 1 }; CREATE round:2 CONTENT { n: 2 }",
                    );
                    const text = yield* db.export();
                    yield* db.query("DELETE round");
                    expect(yield* idsOf("round")).toEqual([]);
                    yield* db.import(text);
                    expect(yield* idsOf("round")).toEqual([1, 2]);
                }),
            },
            {
                name: "a statement the engine refuses fails the import with SurrealImportError",
                run: Effect.gen(function* () {
                    const db = yield* Surreal;
                    const error = yield* failureOf(db.import("OPTION IMPORT;\nTHROW 'boom';"));
                    expect(error).toBeInstanceOf(SurrealImportError);
                }),
            },
        ],
    }),
);
