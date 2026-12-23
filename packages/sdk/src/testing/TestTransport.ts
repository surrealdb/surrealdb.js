/**
 * A scripted transport for tests: the `TestTransport` of `surrealdb/testing`.
 *
 * It implements the transport contract of `transport/Transport.ts` with no network. A script
 * stands in for the server: one function per RPC method, answering with a value or with one of
 * the server's ten error kinds. What can go wrong between the client and the server is not the
 * script's to say. It is a fault, injected through the controls, and each fault fails a call the
 * way the transport contract says that failure happens:
 *
 * - `refuse`: the call is never written, and fails with `SurrealConnectionUnavailableError`.
 * - `stall`: the call is written and no answer comes, until the connection ends or a timeout passes.
 * - `drop`: the call is written and the connection then drops. Every written call fails with
 *   `SurrealCallTerminatedError`, and calls made after it wait for `connect`.
 * - `delay`: the answer comes after a time on the clock.
 * - `hold`: the answer is held until `release`, which hands answers back in any order.
 * - `garble`: the answer cannot be read, and the call fails with `SurrealProtocolError`.
 *
 * A call whose parameters the wire cannot carry, a function or a `Map` among them, is refused as
 * the WebSocket and HTTP transports refuse it: it is never written, and fails with
 * `SurrealEncodeError`, whose `cause` is the codec's `WireValueError`. So a test on this
 * transport cannot pass with a value a real one would not send.
 *
 * Every wait is on Effect's clock, so a test under `effect/testing/TestClock` decides when time
 * passes. Nothing is forked: a call runs on its caller's fiber, and the transport's state changes
 * in one synchronous step, so no order of events depends on the scheduler.
 *
 * A request timeout, when one is configured, covers the wait for a connection and the wait for
 * the answer, as the WebSocket transport's does (decision 19). Its `sent` says whether the call
 * had been written when the time ran out.
 */

import {
    Capability,
    CborCodec,
    type LiveQueryId,
    type RpcMethod,
    type ServerFailure,
    type ServerFeature,
    type SessionId,
    SurrealCallTerminatedError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    SurrealEndpointTerminatedError,
    SurrealHttpError,
    SurrealLiveClosedError,
    SurrealProtocolError,
    SurrealTimeoutError,
    SurrealTransport,
    SurrealUnsupportedFeatureError,
    type SurrealUsageError,
    serverFeatures,
    type TransactionId,
    Transport,
} from "@surrealdb/effect";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

// ---------------------------------------------------------------------------------------------
// The script: what the server answers
// ---------------------------------------------------------------------------------------------

/** One call of one method, as the script sees it. */
export type CallOf<M extends RpcMethod> = Transport.Call & { readonly method: M };

/**
 * The server's answer to one call: a value, or one of the server's ten error kinds. A transport
 * failure is not something a server answers, so it does not fit here: it is a fault.
 */
export type Answer = Effect.Effect<unknown, ServerFailure>;

/**
 * What the scripted server answers, by method. A method left out answers `null`, but for
 * `version`, which answers the configured version, and `begin`, which answers a new
 * transaction id. A key that is not an RPC method of 2.2.2 does not compile.
 */
export type Script = {
    readonly [M in RpcMethod]?: (call: CallOf<M>) => Answer;
};

// ---------------------------------------------------------------------------------------------
// Faults: what goes wrong on the way
// ---------------------------------------------------------------------------------------------

/** Why a refused call was not written. The reasons of `SurrealConnectionUnavailableError`. */
export type RefusalReason = SurrealConnectionUnavailableError["reason"];

/** What goes wrong with one call. Each member fails or delays the call as its comment says. */
export type Fault =
    /** Not written. Fails with `SurrealConnectionUnavailableError` of this reason. */
    | { readonly _tag: "Refuse"; readonly reason: RefusalReason }
    /** Written. No answer comes until the connection ends or a timeout passes. */
    | { readonly _tag: "Stall" }
    /** Written, and then the connection drops: every written call is terminated. */
    | { readonly _tag: "Drop" }
    /** Written, and answered after this time on the clock. */
    | { readonly _tag: "Delay"; readonly duration: Duration.Input }
    /** Written and answered, and the answer is held until `release`. */
    | { readonly _tag: "Hold" }
    /** Written, and its answer cannot be read: `SurrealProtocolError` of `unreadable-frame`. */
    | { readonly _tag: "Garble" };

/** The constructors of each fault. Each fault is frozen. */
export const Fault: {
    readonly refuse: (reason: RefusalReason) => Fault;
    readonly stall: Fault;
    readonly drop: Fault;
    readonly delay: (duration: Duration.Input) => Fault;
    readonly hold: Fault;
    readonly garble: Fault;
} = Object.freeze({
    refuse: (reason: RefusalReason): Fault => Object.freeze({ _tag: "Refuse", reason }),
    stall: Object.freeze({ _tag: "Stall" }),
    drop: Object.freeze({ _tag: "Drop" }),
    delay: (duration: Duration.Input): Fault => Object.freeze({ _tag: "Delay", duration }),
    hold: Object.freeze({ _tag: "Hold" }),
    garble: Object.freeze({ _tag: "Garble" }),
});

/** Which calls a fault applies to, and how many of them. */
export interface FaultOptions {
    /** Only calls of this method. Every method when absent. */
    readonly method?: RpcMethod;
    /** How many matching calls the fault applies to. One when absent. */
    readonly times?: number;
}

// ---------------------------------------------------------------------------------------------
// What the transport received
// ---------------------------------------------------------------------------------------------

/**
 * A call that was written to the scripted server, in the order it was written. An instance of a
 * class this module does not export, so `release` takes only what the transport itself recorded.
 */
class ReceivedRecord {
    readonly #received = true;
    readonly call: Transport.Call;
    /** The clock's time, in milliseconds, when the call was written. */
    readonly at: number;

    constructor(call: Transport.Call, at: number) {
        this.call = call;
        this.at = at;
        Object.freeze(this);
    }

    /** True for every record the transport made. It reads a private field. */
    get genuine(): boolean {
        return this.#received;
    }
}

/** A call the scripted server received. Only the transport makes one. */
export type Received = ReceivedRecord;

/** What the transport does when it is built. */
export interface TestTransportOptions {
    /** What the server answers. */
    readonly script?: Script;
    /** The features this server's version allows. Every one when absent. */
    readonly features?: ReadonlyArray<ServerFeature>;
    /** The server's version, as `version` answers it and an unsupported feature reports it. */
    readonly version?: string;
    /**
     * `connected` (the default): calls are written at once. `connecting`: calls wait until
     * `connect`, as they do before the first socket is ready.
     */
    readonly startup?: "connected" | "connecting";
    /** Covers the wait for a connection and for the answer. No limit when absent. */
    readonly requestTimeout?: Duration.Input;
    /**
     * What the server's endpoints beside `/rpc` answer, such as `/import`: a status and a body.
     * 200 with an empty body when absent. Called once for each request that was sent.
     */
    readonly endpoints?: (
        request: Transport.EndpointRequest,
    ) => Effect.Effect<Transport.EndpointAnswer>;
}

/** The controls of a scripted transport. */
export interface TestTransportControls {
    /** Applies a fault to the next calls that match, in the order faults were injected. */
    readonly inject: (fault: Fault, options?: FaultOptions) => Effect.Effect<void>;
    /** Every call written so far, in the order it was written. */
    readonly received: Effect.Effect<ReadonlyArray<Received>>;
    /** The calls whose answers are held, in the order they were written. */
    readonly held: Effect.Effect<ReadonlyArray<Received>>;
    /**
     * Hands held answers back in the order given: all of them, as written, when none is given.
     * A record that is not held is passed over. Answers the number released.
     */
    readonly release: (order?: ReadonlyArray<Received>) => Effect.Effect<number>;
    /** The connection is ready: calls that wait are written. */
    readonly connect: Effect.Effect<void>;
    /**
     * The connection drops. Every written call fails with `SurrealCallTerminatedError` of
     * `disconnected`, every live query's stream fails with `disconnected` after what it holds,
     * and calls wait for `connect`.
     */
    readonly disconnect: Effect.Effect<void>;
    /**
     * The connection closes for good. A written call fails with `SurrealCallTerminatedError`
     * of `closed`, a waiting call and every later one with `SurrealConnectionUnavailableError`.
     */
    readonly close: (reason?: RefusalReason) => Effect.Effect<void>;
    /** The server sends a notification for a live query. It is staged until it is read. */
    readonly notify: (
        id: LiveQueryId,
        notification: Transport.LiveNotification,
    ) => Effect.Effect<void>;
    /** The server ends a live query: its stream fails with `killed` after what it holds. */
    readonly kill: (id: LiveQueryId) => Effect.Effect<void>;
}

/** The controls of the scripted transport in the context. */
export class TestTransport extends Context.Service<TestTransport, TestTransportControls>()(
    "surrealdb/testing/TestTransport",
) {}

// ---------------------------------------------------------------------------------------------
// The state of the transport. It changes only inside `Effect.sync`, in one step.
// ---------------------------------------------------------------------------------------------

/** A call written to the server and not answered yet. */
interface InFlight {
    readonly method: RpcMethod;
    /** Completed when the connection ends under the call. */
    readonly ended: Deferred.Deferred<never, SurrealCallTerminatedError>;
}

/** An answer held for `release`. */
interface Holding {
    readonly received: Received;
    readonly answer: Exit.Exit<unknown, ServerFailure>;
    readonly released: Deferred.Deferred<Exit.Exit<unknown, ServerFailure>>;
}

interface Rule {
    readonly fault: Fault;
    readonly method: RpcMethod | undefined;
    remaining: number;
}

type Link =
    | { readonly phase: "connected" }
    /** Calls wait on `ready`, which `connect` completes and `close` fails. */
    | {
          readonly phase: "waiting";
          readonly ready: Deferred.Deferred<void, SurrealConnectionUnavailableError>;
      }
    | { readonly phase: "closed"; readonly reason: RefusalReason };

type LiveQueue = Queue.Queue<Transport.LiveNotification, SurrealLiveClosedError>;

/** A fault that lets the call be written. */
type WrittenFault = Exclude<Fault, { readonly _tag: "Refuse" }>;

/** One call, from the caller's side: whether it was written, for the timeout. */
interface Attempt {
    written: boolean;
}

const nullAnswer: Answer = Effect.succeed(null);

/**
 * Builds the transport, its controls and every capability's value. The layers below provide
 * what each kind of transport has.
 */
const build = (options: TestTransportOptions) =>
    Effect.gen(function* () {
        const connection = Transport.connection();
        const wire = new CborCodec({});
        const features = new Set<ServerFeature>(options.features ?? serverFeatures);
        const version = options.version ?? "surrealdb-3.0.0";
        const script = options.script ?? {};
        const status = yield* SubscriptionRef.make<Transport.ConnectionStatus>(
            options.startup === "connecting" ? "connecting" : "connected",
        );

        let link: Link =
            options.startup === "connecting"
                ? { phase: "waiting", ready: Deferred.makeUnsafe() }
                : { phase: "connected" };
        const inFlight = new Set<InFlight>();
        const received: Array<Received> = [];
        const holding: Array<Holding> = [];
        const rules: Array<Rule> = [];
        const live = new Map<LiveQueryId, LiveQueue>();
        let sessions = 0;
        let transactions = 0;

        /** The first rule that matches the call, used once. */
        const takeFault = (method: RpcMethod): Fault | undefined => {
            const index = rules.findIndex(
                (rule) => rule.method === undefined || rule.method === method,
            );
            const rule = rules[index];
            if (rule === undefined) return undefined;
            rule.remaining -= 1;
            if (rule.remaining <= 0) rules.splice(index, 1);
            return rule.fault;
        };

        const liveQueue = (id: LiveQueryId): Effect.Effect<LiveQueue> => {
            const found = live.get(id);
            if (found !== undefined) return Effect.succeed(found);
            return Effect.map(
                Queue.unbounded<Transport.LiveNotification, SurrealLiveClosedError>(),
                (queue) => {
                    live.set(id, queue);
                    return queue;
                },
            );
        };

        /** Ends every live query's stream with `reason`, after what it holds. */
        const endLive = (reason: SurrealLiveClosedError["reason"]) =>
            Effect.suspend(() => {
                // An ended query keeps its queue, so a reader that comes later still gets what it
                // holds, then the end.
                const queues = [...live.values()];
                return Effect.forEach(
                    queues,
                    (queue) =>
                        Queue.fail(queue, new SurrealLiveClosedError({ reason, cause: undefined })),
                    { discard: true },
                );
            });

        /** Ends every written call, in one step. */
        const endWritten = (reason: SurrealCallTerminatedError["reason"]) => {
            const ending = [...inFlight];
            inFlight.clear();
            for (const call of ending)
                Deferred.doneUnsafe(
                    call.ended,
                    Exit.fail(new SurrealCallTerminatedError({ method: call.method, reason })),
                );
            // A held answer belongs to a written call, which has just been terminated.
            holding.length = 0;
        };

        const disconnect: Effect.Effect<void> = Effect.suspend(() => {
            if (link.phase !== "connected") return Effect.void;
            link = { phase: "waiting", ready: Deferred.makeUnsafe() };
            endWritten("disconnected");
            return Effect.andThen(
                SubscriptionRef.set(status, "reconnecting"),
                endLive("disconnected"),
            );
        });

        const connect: Effect.Effect<void> = Effect.suspend(() => {
            if (link.phase !== "waiting") return Effect.void;
            const { ready } = link;
            link = { phase: "connected" };
            Deferred.doneUnsafe(ready, Exit.void);
            return SubscriptionRef.set(status, "connected");
        });

        /** Done when the connection closes: what ends a request to an endpoint in flight. */
        const shut = Deferred.makeUnsafe<void>();
        const close = (reason: RefusalReason = "closed"): Effect.Effect<void> =>
            Effect.suspend(() => {
                if (link.phase === "closed") return Effect.void;
                const before = link;
                link = { phase: "closed", reason };
                Deferred.doneUnsafe(shut, Exit.void);
                if (before.phase === "waiting")
                    Deferred.doneUnsafe(
                        before.ready,
                        Exit.fail(new SurrealConnectionUnavailableError({ reason })),
                    );
                endWritten("closed");
                return Effect.andThen(
                    SubscriptionRef.set(status, "closed"),
                    endLive("disconnected"),
                );
            });

        /** Waits until the connection is ready, or fails if it is closed. */
        const admitted: Effect.Effect<void, SurrealConnectionUnavailableError> = Effect.suspend(
            () => {
                switch (link.phase) {
                    case "connected":
                        return Effect.void;
                    case "closed":
                        return Effect.fail(
                            new SurrealConnectionUnavailableError({ reason: link.reason }),
                        );
                    case "waiting":
                        return Effect.andThen(Deferred.await(link.ready), admitted);
                }
            },
        );

        /** What the script answers to a call. */
        const answerOf = <M extends RpcMethod>(call: CallOf<M>): Answer => {
            const handler: Script[M] = script[call.method];
            if (handler !== undefined) return handler(call);
            if (call.method === "version") return Effect.succeed(version);
            if (call.method === "begin") {
                transactions += 1;
                return Effect.succeed(`transaction-${transactions}`);
            }
            return nullAnswer;
        };

        /** The life of one written call, with the fault it was given. */
        const written = (
            call: Transport.Call,
            record: Received,
            fault: WrittenFault | undefined,
        ): Effect.Effect<unknown, Transport.RequestFailure> => {
            const answered: Effect.Effect<unknown, Transport.RequestFailure> = (() => {
                if (fault === undefined) return answerOf(call);
                switch (fault._tag) {
                    case "Stall":
                        return Effect.never;
                    case "Drop":
                        return Effect.andThen(disconnect, Effect.never);
                    case "Delay":
                        return Effect.andThen(Effect.sleep(fault.duration), answerOf(call));
                    case "Hold":
                        return Effect.flatMap(Effect.exit(answerOf(call)), (answer) => {
                            const held: Holding = {
                                received: record,
                                answer,
                                released: Deferred.makeUnsafe(),
                            };
                            holding.push(held);
                            return Effect.ensuring(
                                Effect.flatten(Deferred.await(held.released)),
                                Effect.sync(() => {
                                    const index = holding.indexOf(held);
                                    if (index >= 0) holding.splice(index, 1);
                                }),
                            );
                        });
                    case "Garble":
                        return Effect.fail(
                            new SurrealProtocolError({ reason: "unreadable-frame", cause: fault }),
                        );
                }
            })();
            const flight: InFlight = { method: call.method, ended: Deferred.makeUnsafe() };
            inFlight.add(flight);
            return Effect.ensuring(
                Effect.raceFirst(answered, Deferred.await(flight.ended)),
                Effect.sync(() => {
                    inFlight.delete(flight);
                }),
            );
        };

        const timedOut = (
            attempt: Attempt,
        ): Effect.Effect<never, SurrealTimeoutError<true> | SurrealTimeoutError<false>> =>
            attempt.written
                ? Effect.fail(new SurrealTimeoutError({ sent: true }))
                : Effect.fail(new SurrealTimeoutError({ sent: false }));

        /** The encoding error of a call's parameters, if the wire cannot carry them. */
        const unencodable = (call: Transport.Call): SurrealEncodeError | undefined => {
            try {
                wire.encode(call.params);
                return undefined;
            } catch (cause) {
                // The codec's strict wire check throws; its error is the cause, as the
                // transports give it.
                return new SurrealEncodeError({ path: "", cause });
            }
        };

        /**
         * One call. A check it carries is made in the turn the call is about to be written, after
         * the wait for a connection, as the real transports make it: a call it refuses is not
         * written, is not received, and fails with the check's error.
         */
        const copy = (value: unknown) => wire.decode<unknown>(wire.encode(value));
        const sessionView = yield* Transport.sessionLedger(copy);

        const send = <W = never>(
            call: Transport.Call,
            recheck?: () => W | undefined,
        ): Effect.Effect<unknown, Transport.RequestFailure | W> =>
            Effect.suspend(() => {
                const attempt: Attempt = { written: false };
                // A call that finds the connection lost again waits again, under the same
                // deadline: it is one call, so its time is not given back.
                const life: Effect.Effect<unknown, Transport.RequestFailure | W> = Effect.andThen(
                    admitted,
                    Effect.flatMap(Clock.currentTimeMillis, (at) => {
                        if (link.phase === "closed")
                            return Effect.fail(
                                new SurrealConnectionUnavailableError({ reason: link.reason }),
                            );
                        if (link.phase === "waiting") return life;
                        const withheld = recheck?.();
                        if (withheld !== undefined) return Effect.fail(withheld);
                        const fault = takeFault(call.method);
                        if (fault?._tag === "Refuse")
                            return Effect.fail(
                                new SurrealConnectionUnavailableError({ reason: fault.reason }),
                            );
                        // The real transports encode the call before they write it, and refuse
                        // what the wire cannot carry; so does this one.
                        const refused = unencodable(call);
                        if (refused !== undefined) return Effect.fail(refused);
                        const record = new ReceivedRecord(Object.freeze({ ...call }), at);
                        received.push(record);
                        attempt.written = true;
                        return written(call, record, fault);
                    }),
                );
                // The call's own deadline, in place of the transport's, as the real transports
                // apply it: it covers the wait for a connection and the wait for the answer.
                const deadline = call.timeout ?? options.requestTimeout;
                return deadline === undefined
                    ? life
                    : Effect.timeoutOrElse(life, {
                          duration: deadline,
                          orElse: () => timedOut(attempt),
                      });
            });

        /** The fields of a call, each read by its name: a check it carries is not one of them. */
        const fieldsOf = (call: Transport.Call): Transport.Call => ({
            method: call.method,
            params: call.params,
            ...(call.session === undefined ? {} : { session: call.session }),
            ...(call.transaction === undefined ? {} : { transaction: call.transaction }),
            ...(call.timeout === undefined ? {} : { timeout: call.timeout }),
        });

        function request(
            call: Transport.CheckedCall,
        ): Effect.Effect<unknown, Transport.RequestFailure | SurrealUsageError>;
        function request(call: Transport.Call): Effect.Effect<unknown, Transport.RequestFailure>;
        function request(
            call: Transport.Call | Transport.CheckedCall,
        ): Effect.Effect<unknown, Transport.RequestFailure | SurrealUsageError> {
            const sent = "recheck" in call ? send(fieldsOf(call), call.recheck) : send(call);
            // What the session is, kept from the calls carried, as a real transport keeps it.
            return sessionView.observe(call, sent);
        }

        const unsupported = (feature: ServerFeature) =>
            new SurrealUnsupportedFeatureError({ feature, version });

        function begin(
            session: SessionId | undefined,
            options: Transport.CheckedBeginOptions,
        ): Effect.Effect<
            TransactionId,
            Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        >;
        function begin(
            session: SessionId | undefined,
            options?: Transport.BeginOptions,
        ): Effect.Effect<TransactionId, Transport.RequestFailure | SurrealUnsupportedFeatureError>;
        function begin(
            session: SessionId | undefined,
            options: Transport.BeginOptions | Transport.CheckedBeginOptions = {},
        ): Effect.Effect<
            TransactionId,
            Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        > {
            if (!features.has("transactions")) return Effect.fail(unsupported("transactions"));
            const call = inSession({ method: "begin", params: [] }, session);
            const timed =
                options.timeout === undefined ? call : { ...call, timeout: options.timeout };
            return Effect.flatMap(
                "recheck" in options ? send(timed, options.recheck) : send(timed),
                transactionOf,
            );
        }

        /** A list is streamed one row to a chunk, and anything else is the statement's value. */
        const chunksOf = (answer: unknown): Stream.Stream<Transport.StreamChunk> =>
            Stream.concat(
                Array.isArray(answer)
                    ? Stream.fromIterable(
                          answer.map(
                              (row: unknown, batch): Transport.StreamChunk => ({
                                  kind: "rows",
                                  statement: 0,
                                  batch,
                                  rows: [row],
                              }),
                          ),
                      )
                    : Stream.make<[Transport.StreamChunk]>({
                          kind: "single",
                          statement: 0,
                          batch: 0,
                          value: answer,
                      }),
                Stream.make<[Transport.StreamChunk]>({
                    kind: "finished",
                    statement: 0,
                    batch: Array.isArray(answer) ? answer.length : 1,
                }),
            );

        function stream(
            call: Transport.CheckedCall,
        ): Stream.Stream<
            Transport.StreamChunk,
            Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        >;
        function stream(
            call: Transport.Call,
        ): Stream.Stream<
            Transport.StreamChunk,
            Transport.RequestFailure | SurrealUnsupportedFeatureError
        >;
        function stream(
            call: Transport.Call | Transport.CheckedCall,
        ): Stream.Stream<
            Transport.StreamChunk,
            Transport.RequestFailure | SurrealUnsupportedFeatureError | SurrealUsageError
        > {
            if (!features.has("query-streaming")) {
                return Stream.fail(unsupported("query-streaming"));
            }
            const answer = "recheck" in call ? send(fieldsOf(call), call.recheck) : send(call);
            return Stream.unwrap(Effect.map(answer, chunksOf));
        }

        const transport: Transport.TransportShape = Object.freeze({
            connection,
            request,
            copy,
            session: sessionView.session,
            credentials: sessionView.credentials,
            supports: (feature: ServerFeature) => features.has(feature),
            status: Object.freeze({
                current: SubscriptionRef.get(status),
                changes: SubscriptionRef.changes(status),
            }),
        });

        const controls: TestTransportControls = Object.freeze({
            inject: (fault: Fault, faultOptions?: FaultOptions) =>
                Effect.sync(() => {
                    rules.push({
                        fault,
                        method: faultOptions?.method,
                        remaining: faultOptions?.times ?? 1,
                    });
                }),
            received: Effect.sync(() => Object.freeze([...received])),
            held: Effect.sync(() => Object.freeze(holding.map((held) => held.received))),
            release: (order?: ReadonlyArray<Received>) =>
                Effect.sync(() => {
                    const chosen =
                        order === undefined
                            ? holding.splice(0)
                            : order.flatMap((record) => {
                                  const index = holding.findIndex(
                                      (held) => held.received === record,
                                  );
                                  return index < 0 ? [] : holding.splice(index, 1);
                              });
                    for (const held of chosen)
                        Deferred.doneUnsafe(held.released, Exit.succeed(held.answer));
                    return chosen.length;
                }),
            connect,
            disconnect,
            close,
            notify: (id: LiveQueryId, notification: Transport.LiveNotification) =>
                Effect.flatMap(liveQueue(id), (queue) =>
                    Effect.asVoid(Queue.offer(queue, notification)),
                ),
            kill: (id: LiveQueryId) =>
                Effect.flatMap(liveQueue(id), (queue) =>
                    Effect.asVoid(
                        Queue.fail(
                            queue,
                            new SurrealLiveClosedError({ reason: "killed", cause: undefined }),
                        ),
                    ),
                ),
        });

        const liveShape: Capability.LiveShape = Object.freeze({
            capability: "live",
            connection,
            notifications: (id: LiveQueryId) =>
                Stream.unwrap(Effect.map(liveQueue(id), (queue) => Stream.fromQueue(queue))),
        });

        const sessionsShape: Capability.SessionsShape = Object.freeze({
            capability: "sessions",
            connection,
            attach: Effect.suspend(() => {
                sessions += 1;
                // A sealed id is made where the transport reads it from its server. This server
                // is the script, so the id is made here.
                const session = `session-${sessions}` as SessionId; // type assertion: see above
                return Effect.as(request({ method: "attach", params: [], session }), session);
            }),
            detach: (session: SessionId) =>
                Effect.asVoid(request({ method: "detach", params: [], session })),
        });

        const transactionsShape: Capability.TransactionsShape = Object.freeze({
            capability: "transactions",
            connection,
            begin,
            commit: (transaction: TransactionId, session: SessionId | undefined) =>
                Effect.asVoid(
                    request(inSession({ method: "commit", params: [], transaction }, session)),
                ),
            cancel: (transaction: TransactionId, session: SessionId | undefined) =>
                Effect.asVoid(
                    request(inSession({ method: "cancel", params: [], transaction }, session)),
                ),
        });

        const streamingShape: Capability.StreamingShape = Object.freeze({
            capability: "streaming",
            connection,
            stream,
        });

        // An endpoint is asked as the WebSocket transport asks one, beside the connection: it
        // does not wait for it. It is refused after the transport closed, checked again when it
        // is sent, and under its deadline; a closing ends one in flight.
        const answerEndpoint =
            options.endpoints ??
            (() => Effect.succeed({ status: 200, contentType: null, body: new Uint8Array() }));
        const endpointRequest = (endpoint: Transport.EndpointRequest) =>
            Effect.suspend(
                (): Effect.Effect<Transport.EndpointAnswer, Transport.EndpointFailure> => {
                    if (link.phase === "closed") {
                        return Effect.fail(
                            new SurrealConnectionUnavailableError({ reason: link.reason }),
                        );
                    }
                    const refused = endpoint.recheck();
                    if (refused !== undefined) return Effect.fail(refused);
                    const answered = Effect.raceFirst(
                        answerEndpoint(endpoint),
                        Effect.andThen(
                            Deferred.await(shut),
                            Effect.fail(
                                new SurrealEndpointTerminatedError({
                                    path: endpoint.path,
                                    reason: "closed",
                                }),
                            ),
                        ),
                    );
                    const deadline = endpoint.timeout ?? options.requestTimeout;
                    return deadline === undefined
                        ? answered
                        : Effect.timeoutOrElse(answered, {
                              duration: deadline,
                              orElse: () => Effect.fail(new SurrealTimeoutError({ sent: true })),
                          });
                },
            );
        const endpointsShape: Capability.EndpointsShape = Object.freeze({
            capability: "endpoints",
            connection,
            request: endpointRequest,
            // The scripted answer, its body as one chunk; a status other than 200 fails it.
            stream: (endpoint: Transport.EndpointRequest) =>
                Stream.unwrap(
                    Effect.map(
                        endpointRequest(endpoint),
                        (answered): Stream.Stream<Uint8Array, SurrealHttpError> =>
                            answered.status === 200
                                ? Stream.make(answered.body)
                                : Stream.fail(
                                      new SurrealHttpError({
                                          status: answered.status,
                                          body: new TextDecoder().decode(answered.body),
                                      }),
                                  ),
                    ),
                ),
        });

        yield* Effect.addFinalizer(() => close("closed"));

        return {
            transport,
            controls,
            liveShape,
            sessionsShape,
            transactionsShape,
            streamingShape,
            endpointsShape,
        };
    });

/** The id of a transaction, read from the answer to `begin`. */
const transactionOf = (answer: unknown): Effect.Effect<TransactionId, SurrealProtocolError> => {
    if (typeof answer !== "string")
        return Effect.fail(
            new SurrealProtocolError({ reason: "unexpected-answer", cause: answer }),
        );
    // A sealed id is made where the transport reads it from the server's answer, which is here.
    const transaction = answer as TransactionId; // type assertion: the one place this transport makes the id
    return Effect.succeed(transaction);
};

/** The call, in the session when there is one. */
const inSession = (call: Transport.Call, session: SessionId | undefined): Transport.Call =>
    session === undefined ? call : { ...call, session };

type Built = Effect.Success<ReturnType<typeof build>>;

const callsOnly = (built: Built) =>
    Context.make(SurrealTransport, built.transport).pipe(
        Context.add(TestTransport, built.controls),
        Context.add(Capability.Endpoints, built.endpointsShape),
        Context.add(Capability.Transfer, {
            capability: "transfer",
            connection: built.endpointsShape.connection,
            via: { kind: "endpoints", endpoints: built.endpointsShape },
        }),
    );

const everyCapability = (built: Built) =>
    callsOnly(built).pipe(
        Context.add(Capability.Live, built.liveShape),
        Context.add(Capability.Sessions, built.sessionsShape),
        Context.add(Capability.Transactions, built.transactionsShape),
        Context.add(Capability.Streaming, built.streamingShape),
    );

/** A scripted transport with every capability, as the WebSocket transport has. */
export type TestTransportLayer = Layer.Layer<SurrealTransport | Capability.All | TestTransport>;
/**
 * A scripted transport with none of the four capabilities of a connection, and the endpoints, as
 * the HTTP transport has.
 */
export type TestTransportCallsOnlyLayer = Layer.Layer<
    SurrealTransport | Capability.Endpoints | Capability.Transfer | TestTransport
>;

/**
 * A scripted transport with every capability. Closing its scope closes the connection: written
 * calls are terminated and waiting ones refused.
 */
export const layer = (options: TestTransportOptions = {}): TestTransportLayer =>
    Layer.effectContext(Effect.map(build(options), everyCapability));

/** A scripted transport with none of the four capabilities, for code that runs over HTTP. */
export const layerCallsOnly = (options: TestTransportOptions = {}): TestTransportCallsOnlyLayer =>
    Layer.effectContext(Effect.map(build(options), callsOnly));
