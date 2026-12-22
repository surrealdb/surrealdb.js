// A transaction's run, from JavaScript: one SurrealQL statement sent in the transaction, as 2.2.2
// sent it, and refused once the transaction has ended.
import assert from "node:assert/strict";
import { deliveryOf, Surreal, SurrealEncodeError, SurrealUsageError } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { layer, TestTransport } from "@surrealdb/effect/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

const { test } = await import(process.versions.bun ? "bun:test" : "node:test");
const answered = { query: () => Effect.succeed([{ status: "OK", time: "1ms", result: 3 }]) };
const client = (script = answered) => Surreal.layer().pipe(Layer.provideMerge(layer({ script })));
const received = Effect.flatMap(TestTransport, (controls) =>
    Effect.map(controls.received, (calls) => calls.map(({ call }) => call)),
);
const methods = Effect.map(received, (calls) => calls.map((call) => call.method));
const refused = (failure, reason) => {
    assert.ok(failure instanceof SurrealUsageError);
    assert.equal(failure.reason, reason);
    assert.equal(deliveryOf(failure), "never-sent");
};
const rejected = (promise) =>
    promise.then(
        () => assert.fail("expected rejection"),
        (failure) => failure,
    );
/** The statement `run` sent in the transaction: the call, with each argument a binding. */
const sentInTransaction = (calls, text, args) => {
    const query = calls[1];
    assert.equal(query.method, "query");
    assert.notEqual(query.transaction, undefined);
    const [sent, bindings] = query.params;
    const names = Object.keys(bindings);
    assert.equal(sent, `${text}(${names.map((name) => `$${name}`).join(", ")})`);
    assert.deepEqual(Object.values(bindings), args);
};

for (const outcome of ["commit", "cancel", "interrupt"]) {
    const end = outcome === "commit" ? "commit" : "cancel";
    test(`Effect transaction run sends a statement, and refuses after ${outcome}`, async () => {
        const program = Effect.gen(function* () {
            const db = yield* Surreal;
            const failure = new Error("cancelled by the body");
            let handle;
            const exit = yield* Effect.exit(
                db.withTransaction((tx) =>
                    Effect.gen(function* () {
                        handle = tx;
                        assert.equal(yield* tx.run("fn::write", [1, "a"]), 3);
                        if (outcome === "cancel") return yield* Effect.fail(failure);
                        if (outcome === "interrupt") return yield* Effect.interrupt;
                    }),
                ),
            );
            if (outcome === "cancel") assert.equal(Exit.findErrorOption(exit).value, failure);
            if (outcome === "interrupt") assert.ok(Exit.hasInterrupts(exit));
            if (outcome === "commit") assert.ok(Exit.isSuccess(exit));
            refused(yield* Effect.flip(handle.run("fn::write")), "transaction-ended");
            assert.deepEqual(yield* methods, ["begin", "query", end]);
            sentInTransaction(yield* received, "fn::write", [1, "a"]);
        });
        await Effect.runPromise(Effect.scoped(Effect.provide(program, client())));
    });
    test(`Promise transaction run sends a statement, and refuses after ${outcome}`, async () => {
        const db = await SurrealClient.connect(client());
        try {
            const abort = new AbortController();
            const failure = new Error("cancelled by the body");
            let handle;
            const call = db.withTransaction(
                async (tx) => {
                    handle = tx;
                    assert.equal(await tx.run("ml::model", "1.0.0", [1, "a"]), 3);
                    if (outcome === "cancel") throw failure;
                    if (outcome === "interrupt") abort.abort();
                },
                { signal: abort.signal },
            );
            if (outcome === "cancel") assert.equal(await rejected(call), failure);
            else if (outcome === "interrupt")
                assert.equal(await rejected(call), abort.signal.reason);
            else await call;
            refused(await rejected(handle.run("fn::write")), "transaction-ended");
            assert.deepEqual(await db.runEffect(methods), ["begin", "query", end]);
            sentInTransaction(await db.runEffect(received), "ml::model<1.0.0>", [1, "a"]);
        } finally {
            await db.close();
        }
    });
}

test("a transaction's run sends no statement for a name or a version that is not one", async () => {
    const db = await SurrealClient.connect(client());
    try {
        await db.withTransaction(async (tx) => {
            const injected = [
                [tx.run("fn::x(); REMOVE TABLE person; RETURN fn::y", []), "name"],
                [
                    tx.run(
                        "ml::model",
                        "1.0.0>(); REMOVE TABLE person; RETURN ml::model<1.0.0",
                        [],
                    ),
                    "version",
                ],
            ];
            for (const [call, path] of injected) {
                const failure = await rejected(call);
                assert.ok(failure instanceof SurrealEncodeError);
                assert.equal(failure.path, path);
            }
        });
        assert.deepEqual(await db.runEffect(methods), ["begin", "commit"]);
    } finally {
        await db.close();
    }
});

test("a detached session takes precedence over an ended transaction", async () => {
    const db = await SurrealClient.connect(client());
    try {
        const session = await db.newSession();
        let handle;
        await session.withTransaction(async (tx) => {
            handle = tx;
        });
        await session.close();
        refused(await rejected(handle.run("fn::write")), "session-closed");
        assert.deepEqual(await db.runEffect(methods), ["attach", "begin", "commit", "detach"]);
    } finally {
        await db.close();
    }
});

test("aborting a native run preserves the signal reason and never resends", async () => {
    let written;
    const started = new Promise((resolve) => {
        written = resolve;
    });
    const db = await SurrealClient.connect(
        client({
            run: () => {
                written();
                return Effect.never;
            },
        }),
    );
    try {
        const abort = new AbortController();
        // A builder sends its call when it is first awaited: this starts it.
        const call = rejected(db.run("fn::slow", [], { signal: abort.signal }));
        await started;
        abort.abort();
        assert.equal(await call, abort.signal.reason);
        assert.deepEqual(await db.runEffect(methods), ["run"]);
    } finally {
        await db.close();
    }
});
