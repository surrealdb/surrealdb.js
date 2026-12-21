/**
 * The 3.0 equivalents that removed rows of `v3/PARITY.md` name, against the real declarations
 * of `surrealdb`. Each compiles as the row writes it, and each row cites the name here that
 * holds its form; nothing here runs.
 */

import {
    AccessToken,
    Auth,
    type Capability,
    type Connection,
    isTransactionConflict,
    jsonify,
    type LiveQueryId,
    type RecordId,
    type Session,
    Surreal,
    surql,
    type Table,
} from "@surrealdb/effect";
import { Effect, Redacted, Schedule, type Scope, Stream, type Types } from "effect";

declare const db: Connection;
declare const id: RecordId;
declare const person: Table;
declare const liveId: LiveQueryId;

/** `*Promise#json`: an answer is `unknown`, and its JSON form is `jsonify(answer)`. */
export const json = db.select(id).pipe(Effect.map((answer) => jsonify(answer)));

/** `*Promise#compile`: the same statement as text is a `BoundQuery` from `surql`, run with `query`. */
export const compiled = db.query(surql`SELECT * FROM ${person} WHERE age > ${18}`);

/** `*Promise#rows`: the rows as they arrive are `queryRows`, under `Capability.Streaming`. */
const rows = db.queryRows(surql`SELECT * FROM ${person}`);
export const rowsNeedStreaming: Types.Equals<
    Stream.Services<typeof rows>,
    Capability.Streaming
> = true;

/** `*Promise#stream`: the chunks as they arrive are `queryStream`, under `Capability.Streaming`. */
declare const chunks: ReturnType<typeof db.queryStream>;
export const chunksNeedStreaming: Types.Equals<
    Stream.Services<typeof chunks>,
    Capability.Streaming
> = true;
export const streamed = Stream.runDrain(db.queryStream(surql`SELECT * FROM ${person}`));

/** `*Promise#retry`: a caller repeats a conflict with `Effect.retry({ while: isTransactionConflict })`. */
export const retried = db
    .update(id, { merge: { n: 1 } })
    .pipe(Effect.retry({ while: isTransactionConflict, times: 3 }));

/** `Query#retry`: the atomic form is `transaction(queries, { retryConflicts })`. */
export const atomic = db.transaction(["UPDATE a SET n += 1", "UPDATE b SET n += 1"], {
    retryConflicts: Schedule.recurs(3),
});

/**
 * `ManagedLivePromise#compile`: the caller writes the `LIVE SELECT`, runs it with `query`, and
 * attaches to its id with `liveOf`.
 */
export const attached = (written: LiveQueryId) => db.liveOf(written);
export const attachedById = attached(liveId);

/**
 * `*#as`: another identity is a client of its own over HTTP, `Surreal.layerHttp` with that
 * identity's `auth`; over WebSocket it is `newSession` or `fork`, then `signin`.
 */
export const otherClient = Surreal.layerHttp("http://localhost:8000/rpc", {
    auth: Auth.token(AccessToken(Redacted.make("token"))),
});
export const otherSession: Effect.Effect<unknown, unknown, Scope.Scope | Capability.Sessions> =
    Effect.gen(function* () {
        const session: Session = yield* db.fork;
        return yield* session.signin({ username: "root", password: Redacted.make("root") });
    });

/**
 * `SurrealTransaction#commit` and `#cancel`: `withTransaction` commits when its body succeeds
 * and cancels when it fails or is interrupted.
 */
export const committed = db.withTransaction((tx) => tx.query("RETURN 1"));
