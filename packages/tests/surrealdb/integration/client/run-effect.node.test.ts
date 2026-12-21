/// <reference lib="esnext.disposable" />
import { describe, test } from "bun:test";
import { Surreal } from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import { Layer } from "effect";
import * as Facade from "../../../../sdk/src/promise/index.ts";
import { exercise, prepare } from "./run-effect-cases.ts";

describe("runEffect on a client and on a session, against SurrealDB", () => {
    test("on node: each program reaches its own session, and settles as a call does", async () => {
        await using db = await Facade.SurrealClient.connect(
            Surreal.layer().pipe(Layer.provideMerge(NodeEngine.layer({ storage: "memory" }))),
        );
        await prepare(db);
        await using session = await db.newSession();
        await exercise(db, session);
    });
});
