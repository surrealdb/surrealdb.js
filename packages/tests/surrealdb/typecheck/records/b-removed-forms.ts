/**
 * More 3.0 forms that removed rows of `v3/PARITY.md` name, against the real declarations: the
 * live handle's members, the retry options, the engines, the dialects, a session's end, and
 * the clauses a statement does not have. Each row cites the name here that holds its form;
 * nothing here runs.
 */

import {
    type Capability,
    type Connection,
    type DateTime,
    isTransactionConflict,
    ok,
    type RecordId,
    Surreal,
    statement,
    type Table,
} from "@surrealdb/effect";
import { NodeEngine } from "@surrealdb/node";
import { WasmEngine } from "@surrealdb/wasm";
import {
    Duration,
    Effect,
    Layer,
    Redacted,
    Schedule,
    Schema,
    type Scope,
    Stream,
    type Types,
} from "effect";

declare const db: Connection;
declare const id: RecordId;
declare const person: Table;
declare const knows: Table;
declare const when: DateTime;

/**
 * `LiveSubscription#subscribe`, `#kill` and `ManagedLiveSubscription#ready`: `live` answers once
 * the query is registered; `Stream.runForEach` over `handle.events` reads it; leaving the scope
 * sends `KILL`.
 */
export const subscribed: Effect.Effect<void, unknown, Capability.Live> = Effect.scoped(
    Effect.gen(function* () {
        const handle = yield* db.live(person);
        yield* Stream.runForEach(Stream.take(handle.events, 1), () => Effect.void);
    }),
);

/** `RetryOptions.*` and `ConnectOptions.retry`: a caller repeats a call with `Effect.retry`. */
const delays = Schedule.exponential("100 millis", 2).pipe(
    Schedule.modifyDelay(({ duration }) =>
        Effect.succeed(Duration.millis(Math.min(Duration.toMillis(duration), 10_000))),
    ),
    Schedule.jittered,
);
export const retriedCall = db
    .update(id, { merge: { n: 1 } })
    .pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
        Effect.retry({ schedule: delays, while: isTransactionConflict }),
        Effect.retry(Schedule.recurs(2)),
    );

/** `RunPromise#args`: the arguments are checked by a typed statement's `bind` (decision 11). */
const square = statement({
    text: "RETURN fn::square($n)",
    bind: (n: number) => ok({ n }),
    decode: ([answer]) => ok(answer),
    classify: false,
});
export const squared = db.execute(square, 4);
// @ts-expect-error the argument is the bind's own, a number, not text
export const squaredText = db.execute(square, "4");

/** `CredentialedRequestOptions.dialect`: each dialect is its own operation. */
export const dialects = [
    db.query("RETURN 1"),
    db.gql("{ person { name } }"),
    db.pgsql("SELECT 1"),
    db.mysql("SELECT 1"),
] as const;

/**
 * `DriverOptions.engines`, `NodeEngine` and `WebAssemblyEngine`: an engine is a transport layer
 * chosen in code, under `Surreal.layer`.
 */
export const onNode: Layer.Layer<Surreal, unknown> = Surreal.layer().pipe(
    Layer.provideMerge(NodeEngine.layer({ storage: "memory" })),
);
export const onWasm: Layer.Layer<Surreal, unknown> = Surreal.layer().pipe(
    Layer.provideMerge(WasmEngine.layerLocal({ storage: "memory" })),
);
export const onWorker: Layer.Layer<Surreal, unknown> = Surreal.layer().pipe(
    Layer.provideMerge(WasmEngine.layerWorker({ storage: "memory" })),
);

/** `SurrealSession#Symbol.asyncDispose`: a session is detached when its scope closes. */
export const detached: Effect.Effect<boolean, unknown, Capability.Sessions> = Effect.scoped(
    Effect.gen(function* () {
        const session = yield* db.newSession({});
        yield* session.signin({ username: "root", password: Redacted.make("root") });
        return yield* session.closed;
    }),
);
export const inScope: Effect.Effect<unknown, unknown, Scope.Scope | Capability.Sessions> =
    db.newSession({});

// The control: the same call without `version` compiles.
export const relateControl = db.relate(id, knows, id, { content: {} });
// @ts-expect-error `RelatePromise#version`: RELATE has no VERSION clause, which 2.2.2 refused
export const relateVersion = db.relate(id, knows, id, { content: {}, version: when });

/** `StatementOf`: an answer is `unknown` until a decoder says what it is (decision 10). */
const undecoded = db.query("SELECT * FROM person");
export const answerIsUnknown: Types.Equals<
    Effect.Success<typeof undecoded>,
    ReadonlyArray<unknown>
> = true;
const decoded = db.query("SELECT * FROM person", {
    decoder: Schema.Tuple([Schema.Array(Schema.Struct({ name: Schema.String }))]),
});
export const answerIsDecoded: Types.Equals<
    Effect.Success<typeof decoded>,
    readonly [ReadonlyArray<{ readonly name: string }>]
> = true;
