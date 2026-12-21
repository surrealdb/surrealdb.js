/**
 * The synchronous section of decision 18, over the whole connection of `@surrealdb/connection`
 * (`withConnection`): one step and the application of its commands, without yielding, and one
 * send attempt at a time.
 *
 * Writing is not a command. When no input is queued, the section takes the connection's next
 * write, hands its bytes to the socket through the sink, and reports the attempt with
 * `send-attempted` in the same turn. Only that input makes the call written, so a call is never
 * marked written without having been handed to `socket.send`. A `send` that threw is reported as
 * such: the connection terminates that one call as sent, ends the socket with a `close-socket`
 * command, and keeps every call that never had its attempt waiting for the next socket.
 *
 * The connection frames every request itself. A request it cannot frame is withdrawn while it
 * waits, which the connection answers as not sent, and comes back as `unwritable`: the sink fails
 * it with the codec's cause. The sink may also withhold a write, when a check made as the call is
 * about to be sent says it must not go (`Withheld`): the call is withdrawn the same way, before
 * anything is handed to the socket. A call held to be written again (`resendPending`) was carried
 * by a socket that ended, so when either happens to it the sink is told it was `abandoned`, not
 * that it was never sent. A write whose socket the sink no longer has means that socket ended: the
 * section steps `socket-closed` for it.
 *
 * A re-entrancy guard queues any input that arrives while a step is being applied, such as one a
 * socket reports from inside `send`, and applies it before the next write is taken. A
 * registration that arrives then is made at once, because its caller needs the id; its send waits
 * for the outer turn.
 *
 * The whole section is plain synchronous code: the transport enters it from one `Effect.sync`, or
 * straight from a socket's callback, and it never suspends. Nothing here imports Effect. What the
 * commands do is the sink's: the transport gives one.
 */
import type {
    CallId,
    Cancellation,
    Connection,
    ConnectionCommand,
    ConnectionIgnored,
    ConnectionInput,
    Generation,
    HandshakeStep,
    Instant,
    LiveQueryId,
    MachineState,
    Pull,
    Registration,
    Request,
    UserCallOptions,
    Write,
} from "@surrealdb/connection";

/**
 * What handing a write's bytes to its socket did.
 *
 * - `returned`: the bytes were handed to `send`, and `send` returned.
 * - `threw`: the bytes were handed to `send`, and `send` threw. The outcome is not known.
 * - `withheld`: the sink decided not to send it, for `reason`. Nothing was handed over.
 * - `no-socket`: the socket of the write has ended. Nothing was handed over.
 */
export type Sent<Reason> =
    | { readonly kind: "returned" }
    | { readonly kind: "threw" }
    | { readonly kind: "withheld"; readonly reason: Reason }
    | { readonly kind: "no-socket" };

/**
 * Why a call was withdrawn before anything of it was handed to its socket. `abandoned` is a call
 * held to be written again (`resendPending`) that could not be, or must not be, written now: a
 * socket that ended carried it, so its outcome there is not known.
 */
export type Refused<Reason> =
    | { readonly kind: "unencodable"; readonly cause: unknown }
    | { readonly kind: "withheld"; readonly reason: Reason }
    | { readonly kind: "abandoned" };

/**
 * What the commands of a step do. Each returns a plain value, so an async function, or one that
 * returns an Effect to be run later, does not fit: the work is done in the step's own turn.
 */
export interface Sink<Owner = unknown, Reason = never> {
    /**
     * Hands the write's bytes to its socket, once, or withholds it. A `send` that throws is caught
     * and reported as `threw`; the sink keeps the cause for the `close-socket` that follows.
     */
    readonly send: (write: Write<Owner>) => Sent<Reason>;
    /** A call was withdrawn before it was handed to its socket. It is not sent. */
    readonly refused: (id: CallId<Owner>, why: Refused<Reason>) => undefined;
    /** One command of a step, in order. */
    readonly command: (command: ConnectionCommand<Owner>) => undefined;
    /** The connection ignored an input. Reported, and nothing else is done. */
    readonly ignored: (input: ConnectionInput<Owner>, why: ConnectionIgnored) => undefined;
}

/**
 * Whether an input was applied before `input` returned, or queued behind the step being applied.
 *
 * A Deferred that the section completes can resume its fiber in the same turn, inside the step.
 * Whatever that fiber gives the section then waits for the step to finish.
 */
export type Entered = "applied" | "queued";

/** The section: the only way the transport reaches its connection. */
export interface Section<Owner = unknown> {
    /** The connection's state, as of the last step applied. */
    readonly state: () => MachineState<Owner>;
    /**
     * Steps the connection with an input, and applies the commands. When the section is applying
     * a step already, the input is queued and applied before that outer step returns: the answer
     * says which, so a caller does not read the state as if a queued input had run.
     */
    readonly input: (input: ConnectionInput<Owner>) => Entered;
    /**
     * Registers a call, and sends what is due. The registration is the connection's own.
     * `registered` is told a user call's id before anything is sent.
     */
    readonly register: {
        (
            origin: "user",
            request: Request,
            options?: UserCallOptions,
            registered?: (id: CallId<Owner>) => void,
        ): Registration<Owner, "user">;
        (
            origin: "internal",
            request: Request,
            generation: Generation<Owner>,
            step: HandshakeStep,
        ): Registration<Owner, "internal">;
    };
    /**
     * Withdraws a call. The answer is the connection's own: whether it had been written. `unread`
     * says its caller did not read a result it had, which the connection then undoes.
     */
    readonly cancel: (id: CallId<Owner>, unread?: "unread") => Cancellation<Owner>;
    /** What the reader of a live query on the socket of `generation` has to take. */
    readonly pull: (generation: Generation<Owner>, id: LiveQueryId) => Pull;
}

/**
 * Makes the section of one connection. The connection is reached through nothing else. `now` is
 * the time a send attempt is reported at: the transport reads it from Effect's clock.
 */
export const make = <Owner, Reason = never>(
    connection: Connection<Owner>,
    sink: Sink<Owner, Reason>,
    now: () => Instant,
): Section<Owner> => {
    const queue: Array<ConnectionInput<Owner>> = [];
    let applying = false;

    const stepNow = (input: ConnectionInput<Owner>): void => {
        const step = connection.step(input);
        if (!step.accepted) {
            sink.ignored(input, step.ignored);
            return;
        }
        for (const command of step.commands) sink.command(command);
    };

    /** Hands one write to its socket and reports what happened, in the same turn. */
    const sendOne = (write: Write<Owner>): void => {
        const sent = sink.send(write);
        switch (sent.kind) {
            case "returned":
            case "threw":
                stepNow({
                    kind: "send-attempted",
                    write,
                    threw: sent.kind === "threw",
                    at: now(),
                });
                return;
            case "withheld": {
                // Nothing was handed over: the call is withdrawn while it waits, so the
                // connection says it was not sent, unless a socket that ended carried it.
                const withdrawn = connection.cancel(write.id);
                sink.refused(
                    write.id,
                    withdrawn.was === "written"
                        ? { kind: "abandoned" }
                        : { kind: "withheld", reason: sent.reason },
                );
                return;
            }
            case "no-socket":
                stepNow({ kind: "socket-closed", generation: write.generation });
                return;
        }
    };

    /**
     * Applies queued inputs until none is left, then sends what is due, one write at a time. An
     * input queued while a write was sent runs before the next write is taken. Only the
     * outermost entry drains.
     */
    const drain = (): void => {
        if (applying) return;
        applying = true;
        try {
            for (;;) {
                const input = queue.shift();
                if (input !== undefined) {
                    stepNow(input);
                    continue;
                }
                const next = connection.next();
                if (next === undefined) break;
                if (next.kind === "unwritable") {
                    sink.refused(next.id, { kind: "unencodable", cause: next.cause });
                    continue;
                }
                if (next.kind === "abandoned") {
                    sink.refused(next.id, { kind: "abandoned" });
                    continue;
                }
                sendOne(next);
            }
        } finally {
            applying = false;
        }
    };

    function register(
        origin: "user",
        request: Request,
        options?: UserCallOptions,
        registered?: (id: CallId<Owner>) => void,
    ): Registration<Owner, "user">;
    function register(
        origin: "internal",
        request: Request,
        generation: Generation<Owner>,
        step: HandshakeStep,
    ): Registration<Owner, "internal">;
    function register(
        ...call:
            | readonly [
                  "user",
                  Request,
                  (UserCallOptions | undefined)?,
                  (((id: CallId<Owner>) => void) | undefined)?,
              ]
            | readonly ["internal", Request, Generation<Owner>, HandshakeStep]
    ): Registration<Owner> {
        if (call[0] === "internal") {
            const registration = connection.register("internal", call[1], call[2], call[3]);
            if (registration.accepted) drain();
            return registration;
        }
        const registration = connection.register("user", call[1], call[2]);
        if (registration.accepted) {
            call[3]?.(registration.id);
            drain();
        }
        return registration;
    }

    return {
        state: () => connection.state,
        input: (input) => {
            const entered: Entered = applying ? "queued" : "applied";
            queue.push(input);
            drain();
            return entered;
        },
        register,
        cancel: (id, unread) => {
            const cancelled = connection.cancel(id, unread);
            // Withdrawing the head of the queue can make another call due, withdrawing a stream
            // that was written registers its `query_cancel`, and withdrawing a result unread
            // registers its clean-up.
            drain();
            return cancelled;
        },
        pull: (generation, id) => connection.pull(generation, id),
    };
};
