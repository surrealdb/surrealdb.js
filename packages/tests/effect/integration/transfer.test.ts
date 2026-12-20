import { describe, expect, test } from "bun:test";
import { SurrealClient } from "@surrealdb/effect";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { has3x, outcome, runWith } from "../helpers";

const is3x = await has3x();

describe("import and export", () => {
    test("exportSql streams the export's bytes", async () => {
        const text = await runWith(
            Effect.gen(function* () {
                yield* SurrealClient.request((db) =>
                    db.query("DEFINE TABLE gadget; CREATE gadget:1 SET name = 'widget'"),
                );
                const chunks = yield* SurrealClient.exportSql().pipe(Stream.runCollect);
                const decoder = new TextDecoder();
                return [...chunks].map((chunk) => decoder.decode(chunk, { stream: true })).join("");
            }),
        );

        expect(text).toContain("DEFINE TABLE gadget");
        expect(text).toContain("widget");
    });

    test("importSql applies SurrealQL, and its Stream ends when it is done", async () => {
        const name = await runWith(
            Effect.gen(function* () {
                yield* SurrealClient.importSql(
                    "OPTION IMPORT; DEFINE TABLE gadget; CREATE gadget:1 SET name = 'imported';",
                ).pipe(Stream.runDrain);
                return yield* SurrealClient.request((db) => db.query("RETURN gadget:1.name"));
            }),
        );

        expect(name).toEqual(["imported"]);
    });

    test("an export imports again elsewhere", async () => {
        const exported = await runWith(
            Effect.gen(function* () {
                yield* SurrealClient.request((db) =>
                    db.query("CREATE gadget:1 SET name = 'moved'"),
                );
                const chunks = yield* SurrealClient.exportSql().pipe(Stream.runCollect);
                return new Blob([...chunks] as BlobPart[]);
            }),
        );

        const name = await runWith(
            Effect.gen(function* () {
                yield* SurrealClient.importSql(exported).pipe(Stream.runDrain);
                return yield* SurrealClient.request((db) => db.query("RETURN gadget:1.name"));
            }),
        );

        expect(name).toEqual(["moved"]);
    });

    test.skipIf(!is3x)("an import which fails is a SurrealError the server reported", async () => {
        const exit = await runWith(
            SurrealClient.importSql("OPTION IMPORT; THROW 'broken';").pipe(
                Stream.runDrain,
                Effect.exit,
            ),
        );

        expect(["ImportError", "ServerError"]).toContain(outcome(exit));
    });
});
