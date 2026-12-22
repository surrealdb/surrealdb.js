// Exercise the obsolete JavaScript call directly. Neither public transaction type has run.
import assert from "node:assert/strict";
import { deliveryOf, Surreal, SurrealUsageError } from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import { layer, TestTransport } from "@surrealdb/effect/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

const { test } = await import(process.versions.bun ? "bun:test" : "node:test");
const client = (script = {}) => Surreal.layer().pipe(Layer.provideMerge(layer({ script })));
const methods = Effect.flatMap(TestTransport, (controls) =>
    Effect.map(controls.received, (calls) => calls.map(({ call }) => call.method)),
);
const options = {
    get decoder() {
        throw new Error("run must refuse the call before reading its decoder");
    },
};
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

for (const outcome of ["commit", "cancel", "interrupt"]) {
    const end = outcome === "commit" ? "commit" : "cancel";
    test(`Effect transaction run refuses before dispatch and after ${outcome}`, async () => {
        const program = Effect.gen(function* () {
            const db = yield* Surreal;
            let handle;
            let failure;
            const exit = yield* Effect.exit(
                db.withTransaction((tx) =>
                    Effect.gen(function* () {
                        handle = tx;
                        failure = yield* Effect.flip(tx.run("fn::write", [], options));
                        refused(failure, "function-in-transaction");
                        if (outcome === "cancel") return yield* Effect.fail(failure);
                        if (outcome === "interrupt") return yield* Effect.interrupt;
                    }),
                ),
            );
            if (outcome === "cancel") assert.equal(Exit.findErrorOption(exit).value, failure);
            if (outcome === "interrupt") assert.ok(Exit.hasInterrupts(exit));
            if (outcome === "commit") assert.ok(Exit.isSuccess(exit));
            refused(yield* Effect.flip(handle.run("fn::write")), "transaction-ended");
            assert.deepEqual(yield* methods, ["begin", end]);
        });
        await Effect.runPromise(Effect.scoped(Effect.provide(program, client())));
    });
    test(`Promise transaction run refuses before dispatch and after ${outcome}`, async () => {
        const db = await SurrealClient.connect(client());
        try {
            const abort = new AbortController();
            let handle;
            let failure;
            const call = db.withTransaction(
                async (tx) => {
                    handle = tx;
                    failure = await rejected(tx.run("fn::write", [], options));
                    refused(failure, "function-in-transaction");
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
            assert.deepEqual(await db.runEffect(methods), ["begin", end]);
        } finally {
            await db.close();
        }
    });
}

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
