/**
 * The life of a call on the WebSocket transport (decisions 19, 20 and 22).
 *
 * Registering a call, waiting for it and withdrawing it are one `Effect.acquireUseRelease`, so a
 * call that is registered is always withdrawn when its caller stops waiting, whether it got its
 * answer, timed out or was interrupted. Interrupting a call stops the wait; the server carries on.
 *
 * The request timeout wraps the whole call, the wait for a connection included. When it passes,
 * the call is withdrawn first, and `SurrealTimeoutError`'s `sent` is the connection's answer to
 * that withdrawal: `waiting` was not sent, `written` was. A call whose outcome had already come
 * is reported as that outcome says.
 *
 * A call may carry a check that is made again in the turn it is about to be written (`Recheck`):
 * a call that waited for a connection may have outlived what admitted it. A check that fails
 * withholds the call, which is withdrawn unsent, and the call fails with the check's error. A
 * call held to be written again (`resendPending`) that is withdrawn that way, or whose frame cannot
 * be made on the new socket, was carried by a socket that ended: it fails with
 * `SurrealCallTerminatedError`, as it would have without `resendPending`.
 *
 * An error is built from the connection's outcome, never from a guess (decision 31).
 */
import type {
    CallId,
    Cancellation,
    CallError as ConnectionCallError,
    Generation,
    HandshakeStep,
    Outcome,
    OutcomeFor,
    Passed,
    Registration,
    Request,
    SettleCommand,
    UnavailableReason,
    UserCallOptions,
} from "@surrealdb/connection";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
    type RpcMethod,
    type ServerFailure,
    SurrealCallTerminatedError,
    SurrealConnectError,
    SurrealConnectionUnavailableError,
    SurrealEncodeError,
    type SurrealProtocolError,
    SurrealTimeoutError,
} from "../errors.ts";
import type { Refused, Section } from "./section.ts";
import { failureOf } from "./server-report.ts";
import type { Delivered } from "./sessions.ts";

/** What a call on the WebSocket transport can fail with. Exact: nothing else can happen. */
export type CallError =
    | SurrealConnectionUnavailableError
    | SurrealCallTerminatedError
    | SurrealTimeoutError<true>
    | SurrealTimeoutError<false>
    | SurrealEncodeError
    | SurrealProtocolError
    | ServerFailure;

/**
 * What a call of the handshake can fail with. A call of the handshake that times out before it
 * was written fails the dial, so it never times out unsent.
 */
export type HandshakeCallError =
    | SurrealConnectError
    | SurrealCallTerminatedError
    | SurrealConnectionUnavailableError
    | SurrealTimeoutError<true>
    | SurrealEncodeError
    | SurrealProtocolError
    | ServerFailure;

/** A request whose method is one the client sends, so an error can name it. */
export type RpcRequest = Request & { readonly method: RpcMethod };

/** Why the transport withheld a call it was about to write. */
export type Withheld =
    /** The call's own check failed (`Recheck`). */
    | "rechecked"
    /** A query that must be streamed was going to be sent whole: this socket cannot stream. */
    | "not-streamed";

/**
 * A check made in the turn a call is about to be written: it gives the error the call fails with
 * when it must not be sent, and `undefined` when it may go. It runs inside the synchronous
 * section, so it must be plain synchronous code that does not throw.
 */
export type Recheck<E> = () => E | undefined;

/**
 * How a held call ended: the connection's outcome, with the evidence of its handshake step when
 * it is a call of the handshake answered with a result, or a withdrawal before anything of it was
 * handed to the socket.
 */
type Ending<Owner> =
    | {
          readonly kind: "outcome";
          readonly outcome: Outcome<ConnectionCallError>;
          readonly passed: Passed<Owner> | undefined;
      }
    | { readonly kind: "refused"; readonly why: Refused<Withheld> };

/** A registered call that a caller waits on: where its ending goes, and the ending once it came. */
export interface Held<Owner> {
    readonly id: CallId<Owner>;
    readonly done: Deferred.Deferred<Ending<Owner>>;
    ending: Ending<Owner> | undefined;
}

/** A call the connection would not take, with the outcome that says why: it was never sent. */
interface Refusal {
    readonly accepted: false;
    readonly outcome: OutcomeFor<"waiting">;
}

/**
 * Registers one call through the section. `registered` is told the call's id as soon as the
 * connection gives it, before the section sends anything.
 */
export type Register<Owner, From extends "user" | "internal"> = (
    registered: (id: CallId<Owner>) => void,
) => Registration<Owner, From>;

/**
 * The calls of one connection that wait for their ending. The sink of the section settles them
 * through `settle` and `refuse`, in the section's own turn, and asks `mayWrite` of each write.
 */
export interface Calls<Owner = unknown> {
    readonly settle: (command: SettleCommand<Owner, ConnectionCallError>) => undefined;
    /** A call withdrawn before it was handed to its socket: not sent, and failed with `why`. */
    readonly refuse: (id: CallId<Owner>, why: Refused<Withheld>) => undefined;
    /** Whether a call's check lets it be written now. A call with no check may always go. */
    readonly mayWrite: (id: CallId<Owner>) => boolean;
    /** Registers a call through the section, and holds it, with the check made as it is sent. */
    readonly admit: {
        /** A user call is never refused for its phase or its socket: it waits instead. */
        (register: Register<Owner, "user">, recheck?: () => boolean): Held<Owner> | Refusal;
        /** A call of the handshake is refused once its socket's handshake is over. */
        (register: Register<Owner, "internal">): Held<Owner> | Refusal | "refused";
    };
    readonly withdraw: (
        held: Held<Owner>,
        cancel: (id: CallId<Owner>) => Cancellation<Owner>,
    ) => Cancellation<Owner>;
}

export const makeCalls = <Owner>(): Calls<Owner> => {
    const holding = new Map<CallId<Owner>, Held<Owner>>();
    // An ending that came while its call was being registered, before it was held: a call whose
    // send threw, or that was withdrawn unsent, ends inside its own registration.
    const early = new Map<CallId<Owner>, Ending<Owner>>();
    const checks = new Map<CallId<Owner>, () => boolean>();

    const deliver = (held: Held<Owner>, ending: Ending<Owner>): void => {
        held.ending = ending;
        Deferred.doneUnsafe(held.done, Exit.succeed(ending));
    };

    const end = (id: CallId<Owner>, ending: Ending<Owner>): undefined => {
        checks.delete(id);
        const held = holding.get(id);
        if (held === undefined) early.set(id, ending);
        else {
            holding.delete(id);
            deliver(held, ending);
        }
        return undefined;
    };

    function admit(
        register: Register<Owner, "user">,
        recheck?: () => boolean,
    ): Held<Owner> | Refusal;
    function admit(register: Register<Owner, "internal">): Held<Owner> | Refusal | "refused";
    function admit(
        register: Register<Owner, "user"> | Register<Owner, "internal">,
        recheck?: () => boolean,
    ): Held<Owner> | Refusal | "refused" {
        // The check is filed under the call's id before anything is sent: the section sends what
        // is due inside the registration, this call among it.
        const registration: Registration<Owner> = register((id) => {
            if (recheck !== undefined) checks.set(id, recheck);
        });
        if (!registration.accepted) {
            return "outcome" in registration
                ? { accepted: false, outcome: registration.outcome }
                : "refused";
        }
        const held: Held<Owner> = {
            id: registration.id,
            done: Deferred.makeUnsafe<Ending<Owner>>(),
            ending: undefined,
        };
        const already = early.get(held.id);
        if (already === undefined) holding.set(held.id, held);
        else {
            early.delete(held.id);
            deliver(held, already);
        }
        return held;
    }

    return {
        settle: (command) =>
            end(command.id, { kind: "outcome", outcome: command.outcome, passed: command.passed }),
        refuse: (id, why) => end(id, { kind: "refused", why }),
        mayWrite: (id) => {
            const check = checks.get(id);
            return check === undefined || check();
        },
        admit,
        withdraw: (held, cancel) => {
            holding.delete(held.id);
            early.delete(held.id);
            checks.delete(held.id);
            return cancel(held.id);
        },
    };
};

/**
 * What a call that was never sent fails with, by why it was not. `disconnected` is given only to
 * a call of the handshake whose socket ended before its turn came (`UnavailableReason`).
 */
type Unavailable<E> = (reason: UnavailableReason) => Effect.Effect<never, E>;

/** A user call waits for the next socket instead, so the connection never ends one `disconnected`. */
const userUnavailable: Unavailable<SurrealConnectionUnavailableError> = (reason) =>
    reason === "disconnected"
        ? Effect.die("the connection ended a user call as unavailable for `disconnected`")
        : Effect.fail(new SurrealConnectionUnavailableError({ reason }));

/** A call of the handshake whose socket ended before it was sent fails the dial. */
const handshakeUnavailable: Unavailable<SurrealConnectError | SurrealConnectionUnavailableError> = (
    reason,
) =>
    reason === "disconnected"
        ? Effect.fail(
              new SurrealConnectError({
                  attempts: 1,
                  cause: "the socket ended before the handshake's call was sent",
              }),
          )
        : Effect.fail(new SurrealConnectionUnavailableError({ reason }));

/**
 * What a withheld call fails with. A call is withheld only for a check it carries, so a call made
 * with none (`W` is `never`) cannot reach `onWithheld`.
 */
type OnWithheld<W> = (reason: Withheld) => Effect.Effect<never, W>;

/** A call that carries no check: a withheld ending is a defect of the transport. */
const neverWithheld: OnWithheld<never> = (reason) =>
    Effect.die(`a call that carries no check was withheld: ${reason}`);

/** The error or the value an ending stands for. */
const fromEnding = <Owner, E, W>(
    method: RpcMethod,
    ending: Ending<Owner>,
    unavailable: Unavailable<E>,
    onWithheld: OnWithheld<W>,
): Effect.Effect<
    unknown,
    E | W | SurrealCallTerminatedError | SurrealEncodeError | SurrealProtocolError | ServerFailure
> => {
    if (ending.kind === "outcome") return fromOutcome(method, ending.outcome, unavailable);
    const why = ending.why;
    switch (why.kind) {
        case "unencodable":
            return encodeFailure(why.cause);
        case "withheld":
            return onWithheld(why.reason);
        case "abandoned":
            return Effect.fail(new SurrealCallTerminatedError({ method, reason: "disconnected" }));
    }
};

const encodeFailure = (cause: unknown): Effect.Effect<never, SurrealEncodeError> =>
    Effect.fail(new SurrealEncodeError({ path: "", cause }));

/** The error or the value an outcome stands for. */
const fromOutcome = <E>(
    method: RpcMethod,
    outcome: Outcome<ConnectionCallError>,
    unavailable: Unavailable<E>,
): Effect.Effect<
    unknown,
    E | SurrealCallTerminatedError | SurrealProtocolError | ServerFailure
> => {
    switch (outcome.kind) {
        case "result":
            return Effect.succeed(outcome.value);
        case "server-error":
            // The connection's wire read the frame's error into its kind; nothing is read again.
            return Effect.fail(failureOf(outcome.error));
        case "terminated":
            return Effect.fail(new SurrealCallTerminatedError({ method, reason: outcome.reason }));
        case "unavailable":
            return unavailable(outcome.reason);
    }
};

/** A registration the connection refused: its outcome says it was never sent. */
const refusedWith = <E>(refusal: Refusal, unavailable: Unavailable<E>): Effect.Effect<never, E> =>
    unavailable(refusal.outcome.reason);

/** Whether a held call's ending says it reached a socket. */
const wasSent = <Owner>(held: Held<Owner> | undefined): boolean => {
    const ending = held?.ending;
    if (ending === undefined) return false;
    return ending.kind === "outcome" ? ending.outcome.sent : ending.why.kind === "abandoned";
};

/**
 * Whether a call that timed out had been sent, from what the connection said when it was
 * withdrawn. `undefined` is a call that was never registered.
 */
const timedOut = <Owner>(
    withdrawn: Cancellation<Owner> | undefined,
    held: Held<Owner> | undefined,
): SurrealTimeoutError<true> | SurrealTimeoutError<false> => {
    if (withdrawn === undefined) return new SurrealTimeoutError({ sent: false });
    switch (withdrawn.was) {
        case "waiting":
            return new SurrealTimeoutError({ sent: false });
        case "written":
            return new SurrealTimeoutError({ sent: true });
        case "settled":
            // The ending came in the same turn as the timer. It says whether the call was sent.
            return wasSent(held)
                ? new SurrealTimeoutError({ sent: true })
                : new SurrealTimeoutError({ sent: false });
    }
};

/**
 * How a call that was registered ended, for what it did to its session: from its ending when it
 * had one, and otherwise from what the connection said when it was withdrawn.
 */
const deliveredOf = <Owner>(
    ending: Ending<Owner> | undefined,
    withdrawn: Cancellation<Owner>,
): Delivered => {
    if (ending === undefined)
        return withdrawn.was === "written" ? { kind: "unknown" } : { kind: "refused" };
    if (ending.kind === "refused")
        return ending.why.kind === "abandoned" ? { kind: "unknown" } : { kind: "refused" };
    switch (ending.outcome.kind) {
        case "result":
            return { kind: "answered", value: ending.outcome.value };
        case "terminated":
            return { kind: "unknown" };
        case "server-error":
        case "unavailable":
            return { kind: "refused" };
    }
};

/** How one user call is made. */
export interface UserCallConfig<W> {
    readonly timeout?: Duration.Input | undefined;
    /** Told how a registered call ended, in the turn it is withdrawn. */
    readonly observe?: ((delivered: Delivered) => void) | undefined;
    /** How the connection may send it: as a stream, where the socket streams. */
    readonly options?: UserCallOptions | undefined;
    /** The check made as the call is about to be written. */
    readonly recheck?: Recheck<W> | undefined;
}

/**
 * One user call: registered, waited for, and withdrawn when the wait ends. With a timeout, the
 * timeout covers all of it. `observe` is told how a registered call ended, in the turn it is
 * withdrawn: answered, refused, or written with its outcome unknown. A call with a `recheck` is
 * withheld, unsent, when the check fails as it is about to be written, and fails with its error.
 */
export const userCall = <Owner, W = never>(
    section: Section<Owner>,
    calls: Calls<Owner>,
    request: RpcRequest,
    config: UserCallConfig<W> = {},
): Effect.Effect<unknown, CallError | W> =>
    Effect.suspend(() => {
        let withdrawn: Cancellation<Owner> | undefined;
        let held: Held<Owner> | undefined;
        let refusedBy: W | undefined;
        const recheck = config.recheck;
        const mayWrite =
            recheck === undefined
                ? undefined
                : (): boolean => {
                      refusedBy = recheck();
                      return refusedBy === undefined;
                  };
        const onWithheld: OnWithheld<W> = (reason) =>
            refusedBy === undefined
                ? Effect.die(`a call was withheld (${reason}) though its check let it go`)
                : Effect.fail(refusedBy);
        const call = Effect.acquireUseRelease(
            Effect.sync(() =>
                calls.admit(
                    (registered) => section.register("user", request, config.options, registered),
                    mayWrite,
                ),
            ),
            (admitted) => {
                if (!("id" in admitted)) return refusedWith(admitted, userUnavailable);
                held = admitted;
                return Effect.flatMap(Deferred.await(admitted.done), (ending) =>
                    fromEnding(request.method, ending, userUnavailable, onWithheld),
                );
            },
            (admitted, exit) =>
                Effect.sync(() => {
                    if (!("id" in admitted)) return;
                    const ending = admitted.ending;
                    // A call that ended without giving its caller an answer it had leaves that
                    // answer unread: the connection undoes what it made.
                    const unread = Exit.isSuccess(exit) ? undefined : "unread";
                    const answer = calls.withdraw(admitted, (id) => section.cancel(id, unread));
                    withdrawn = answer;
                    config.observe?.(deliveredOf(ending, answer));
                }),
        );
        const timeout = config.timeout;
        return timeout === undefined
            ? call
            : Effect.timeoutOrElse(call, {
                  duration: timeout,
                  orElse: () => Effect.fail(timedOut(withdrawn, held)),
              });
    });

/**
 * Waits for a held user call to end, and fails as its ending says. A streamed query's reader uses
 * it to learn how its call ended: `onWithheld` says what a call withheld unsent fails with.
 */
export const awaitEnding = <Owner, W>(
    held: Held<Owner>,
    method: RpcMethod,
    onWithheld: OnWithheld<W>,
): Effect.Effect<unknown, CallError | W> =>
    Effect.flatMap(Deferred.await(held.done), (ending) =>
        fromEnding(method, ending, userUnavailable, onWithheld),
    );

/** What a user call that the connection would not take fails with: it was never sent. */
export const refusal = (refused: {
    readonly accepted: false;
    readonly outcome: OutcomeFor<"waiting">;
}): Effect.Effect<never, SurrealConnectionUnavailableError> =>
    refusedWith(refused, userUnavailable);

/** The answer to a call of the handshake, and the connection's evidence that its step passed. */
export interface HandshakeAnswer<Owner = unknown> {
    readonly value: unknown;
    /** Given only for an answer that is a result. */
    readonly passed: Passed<Owner> | undefined;
}

/**
 * One call of one step of the handshake of the socket of `generation`. It is queued on that
 * socket at once or refused, and never waits for another socket: a refusal means the socket's
 * handshake is over, and fails the dial. A timeout of a call that was never written fails the
 * dial; one of a call that was written is reported as sent.
 */
export const handshakeCall = <Owner>(
    section: Section<Owner>,
    calls: Calls<Owner>,
    generation: Generation<Owner>,
    step: HandshakeStep,
    request: RpcRequest,
    timeout: Duration.Input | undefined,
): Effect.Effect<HandshakeAnswer<Owner>, HandshakeCallError> =>
    Effect.suspend(() => {
        let withdrawn: Cancellation<Owner> | undefined;
        let held: Held<Owner> | undefined;
        const call = Effect.acquireUseRelease(
            Effect.sync(() =>
                calls.admit(() => section.register("internal", request, generation, step)),
            ),
            (admitted): Effect.Effect<HandshakeAnswer<Owner>, HandshakeCallError> => {
                if (admitted === "refused") {
                    return Effect.fail(
                        new SurrealConnectError({
                            attempts: 1,
                            cause: "the socket's handshake is over",
                        }),
                    );
                }
                if (!("id" in admitted)) return refusedWith(admitted, handshakeUnavailable);
                held = admitted;
                return Effect.flatMap(Deferred.await(admitted.done), (ending) =>
                    Effect.map(
                        fromEnding(request.method, ending, handshakeUnavailable, neverWithheld),
                        (value): HandshakeAnswer<Owner> => ({
                            value,
                            passed: ending.kind === "outcome" ? ending.passed : undefined,
                        }),
                    ),
                );
            },
            (admitted) =>
                Effect.sync(() => {
                    if (admitted !== "refused" && "id" in admitted) {
                        withdrawn = calls.withdraw(admitted, section.cancel);
                    }
                }),
        );
        return timeout === undefined
            ? call
            : Effect.timeoutOrElse(call, {
                  duration: timeout,
                  orElse: (): Effect.Effect<
                      never,
                      SurrealConnectError | SurrealTimeoutError<true>
                  > =>
                      timedOut(withdrawn, held).sent
                          ? Effect.fail(new SurrealTimeoutError({ sent: true }))
                          : Effect.fail(
                                new SurrealConnectError({
                                    attempts: 1,
                                    cause: "handshake timed out",
                                }),
                            ),
              });
    });
