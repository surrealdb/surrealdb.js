/**
 * Type tests of the connection machine's contract. Nothing here runs.
 *
 * Each `@ts-expect-error` line is a mistake that must not compile. They prove decisions 16, 17,
 * 18, 22 and 31 as far as a type can: the rest is the property test in `unit/machine`.
 *
 * `A` and `B` stand for the owners of two machines. Outside `withMachine` no code can name a real
 * machine's owner; these tests declare values of a named owner to show that two never mix.
 */
import {
    answered,
    attempt,
    type CallError,
    type CallId,
    type Cancellation,
    type ClosedReason,
    type Command,
    type ConnectionMachine,
    type Gate,
    type Generation,
    type HandshakeDone,
    type InputIn,
    type MachineOwner,
    type MachineState,
    type Outcome,
    type OutcomeFor,
    offer,
    type Passed,
    type Registration,
    type Request,
    type Sent,
    type SettleCommand,
    type Ticket,
    terminated,
    type UnavailableReason,
    unavailable,
    type WaitingCall,
    type WritableIn,
    type WrittenCall,
    withdrawWaiting,
    withdrawWritten,
    withMachine,
} from "@surrealdb/connection";
import type { Types } from "effect";

type A = "machine A";
type B = "machine B";

declare const machine: ConnectionMachine<A>;
declare const other: ConnectionMachine<B>;
declare const owner: MachineOwner<A>;
declare const id: CallId<A>;
declare const generation: Generation<A>;
declare const otherId: CallId<B>;
declare const otherGeneration: Generation<B>;
declare const request: Request;

declare const handshaking: Gate<A, "handshaking">;
declare const ready: Gate<A, "ready">;
declare const someOpenPhase: Gate<A>;
declare const otherReady: Gate<B, "ready">;
declare const connecting: Extract<MachineState<A>, { readonly phase: "connecting" }>;

declare const userCall: WaitingCall<A, "user">;
declare const internalCall: WaitingCall<A, "internal">;
declare const anyCall: WaitingCall<A>;
declare const written: WrittenCall<A>;
declare const ticket: Ticket<A>;
declare const otherTicket: Ticket<B>;

declare const version: Passed<A, "version">;
declare const authenticated: Passed<A, "authenticate">;
declare const restored: Passed<A, "restore">;
declare const anyPassed: Passed<A>;
declare const otherVersion: Passed<B, "version">;

const ofTheUser = machine.register("user", request);
const ofTheHandshake = machine.register("internal", request, generation, "version");
const done: HandshakeDone<A> = {
    kind: "handshake-done",
    generation,
    version,
    authentication: authenticated,
    restored: [restored],
};

// ---- What is allowed.

export const allowed = {
    userWhenReady: offer(owner, ready, userCall),
    internalWhenReady: offer(owner, ready, internalCall),
    internalInHandshake: offer(owner, handshaking, internalCall),
    eitherWhenReady: offer(owner, ready, anyCall),
    sent: attempt(ticket, userCall),
    refused: unavailable(userCall, "closed"),
    cut: terminated(written, "disconnected"),
    answer: answered(owner, written, { ok: true, value: 1 }),
    attempted: machine.step({ kind: "send-attempted", ticket, threw: false }),
    unauthenticated: machine.step({ ...done, authentication: "unauthenticated" }),
    done: machine.step(done),
    // Inside `withMachine`, the owner is the callback's own, and values that hold none leave it.
    phase: withMachine((inside) => inside.state.phase),
};

// ---- A machine and its values stay inside `withMachine` (decision 31).

// @ts-expect-error the machine cannot be the callback's answer: its owner has no name outside
export const escapedMachine = withMachine((inside) => inside);

// @ts-expect-error nor can an id it made
export const escapedId = withMachine((inside) => inside.register("user", request));

// @ts-expect-error nor its ticket
export const escapedTicket = withMachine((inside) => inside.next());

// ---- The values of one machine do not fit another (decision 31).

// @ts-expect-error an id of one machine cannot be cancelled on another
export const foreignCancel = other.cancel(id);

export const foreignReply = machine.step({
    kind: "reply",
    generation,
    // @ts-expect-error a reply on one machine cannot name a call of another
    id: otherId,
    reply: { ok: true, value: 1 },
});

// @ts-expect-error a socket of one machine is not a socket of another
export const foreignSocket = machine.step({ kind: "socket-closed", generation: otherGeneration });

export const foreignTicket = machine.step({
    kind: "send-attempted",
    // @ts-expect-error a ticket of one machine cannot report a send on another
    ticket: otherTicket,
    threw: false,
});

// @ts-expect-error the evidence of one machine does not finish the handshake of another
export const foreignEvidence = machine.step({ ...done, version: otherVersion });

// @ts-expect-error a gate of one machine does not offer a call of another
export const foreignGate = offer(owner, otherReady, userCall);

// @ts-expect-error an id whose machine is not known is not this machine's
export const unownedId = machine.cancel(id as CallId); // type assertion: an id whose owner is erased

// ---- A call becomes written only through a send attempt, one call per attempt (decision 18).

// @ts-expect-error a waiting call is not written by itself: it needs the ticket of its attempt
export const writtenWithoutTicket = attempt(userCall);

// @ts-expect-error a ticket reports one attempt: it is not a list of them
export const batched = machine.step({ kind: "send-attempted", ticket: [ticket], threw: false });

// @ts-expect-error an attempt says whether `send` threw: it cannot be left out
export const unreported = machine.step({ kind: "send-attempted", ticket });

// @ts-expect-error a ticket comes only from the machine
export const forgedTicket: Ticket<A> = {
    kind: "ticket",
    id,
    origin: "user",
    generation,
    request,
    step: undefined,
};

// @ts-expect-error a ticket copied with another call's id is not a ticket
export const retargetedTicket: Ticket<A> = { ...ticket, id };

// @ts-expect-error writing is not a command: nothing builds one to hand the driver
export const writeCommand: Command<A> = { kind: "write", id, generation, request };

// ---- Nothing written is written again (decisions 17 and 31).

// @ts-expect-error a written call is not a waiting call, so it cannot be offered again
export const writtenTwice = offer(owner, ready, written);

// @ts-expect-error what `attempt` returns cannot be given back to it
export const writtenAgain = attempt(ticket, attempt(ticket, userCall));

// @ts-expect-error a written call holds no request: there is nothing to send again
export const noRequestLeft = written.request;

// ---- A user call is not sent before the ready phase (decision 16).

// @ts-expect-error the gate of the handshake lets internal calls through and nothing else
export const userInHandshake = offer(owner, handshaking, userCall);

// @ts-expect-error a call whose origin is not known may be a user call
export const unknownOriginInHandshake = offer(owner, handshaking, anyCall);

// @ts-expect-error a gate whose phase is not known counts as the handshake
export const userThroughUnknownGate = offer(owner, someOpenPhase, userCall);

// @ts-expect-error a phase without a socket is not a gate
export const withoutSocket = offer(owner, connecting, internalCall);

// @ts-expect-error a gate needs a generation that the machine made
export const forgedGate = offer(owner, { phase: "ready", generation: 1 }, userCall);

const handMade: {
    readonly kind: "gate";
    readonly phase: "ready";
    readonly generation: Generation<A>;
} = { kind: "gate", phase: "ready", generation };
// @ts-expect-error a gate comes only from the machine, even with the generation of a real socket
export const handMadeGate = offer(owner, handMade, userCall);

// @ts-expect-error the gate of the handshake copied with another phase is not the ready gate
export const relabelledGate = offer(owner, { ...handshaking, phase: "ready" as const }, userCall);

// @ts-expect-error the package does not hand out the maker of the ready gate
export { readyGate as readyGateMaker } from "@surrealdb/connection";

// ---- The phase becomes ready only on evidence (decision 31).

// @ts-expect-error the handshake does not finish on a flag
export const onAFlag = machine.step({ kind: "handshake-done", generation });

// @ts-expect-error nor without the evidence of the version check
export const withoutVersion = machine.step({ ...done, version: undefined });

// @ts-expect-error the evidence of one step is not the evidence of another
export const authenticationAsVersion = machine.step({ ...done, version: authenticated });

// @ts-expect-error evidence whose step is not known is no step's evidence
export const unknownStep = machine.step({ ...done, version: anyPassed });

// @ts-expect-error a restore is not authentication
export const restoreAsAuthentication = machine.step({ ...done, authentication: restored });

// @ts-expect-error authentication is evidence or the statement that there is none, not a flag
export const authenticationFlag = machine.step({ ...done, authentication: true });

// @ts-expect-error evidence comes only from the machine
export const forgedEvidence: Passed<A, "version"> = {
    kind: "passed",
    step: "version",
    id,
    generation,
};

// @ts-expect-error evidence copied onto another call is not evidence
export const copiedEvidence: Passed<A, "version"> = { ...version, id };

// @ts-expect-error a call of the handshake names its step
export const withoutStep = machine.register("internal", request, generation);

// @ts-expect-error and its step is one of the handshake's
export const otherStep = machine.register("internal", request, generation, "query");

// ---- An outcome cannot misreport delivery (decisions 22 and 31).

// @ts-expect-error a written call cannot be reported as not sent
export const writtenAsUnsent = unavailable(written, "closed");

// @ts-expect-error a call that was never written cannot be terminated
export const unsentAsTerminated = terminated(userCall, "closed");

// @ts-expect-error a call that was never written has no answer
export const unsentAsAnswered = answered(owner, userCall, { ok: true, value: 1 });

// @ts-expect-error cancelling a written call cannot say it was not sent
export const withdrawnAsUnsent: false = withdrawWritten(written).sent;

// @ts-expect-error cancelling a waiting call cannot say it was sent
export const withdrawnAsSent: true = withdrawWaiting(userCall).sent;

// @ts-expect-error the answer for a waiting call needs a waiting call
export const wrongWithdrawal = withdrawWaiting(written);

declare const settle: SettleCommand<A>;
// @ts-expect-error what an outcome says about delivery cannot be written
settle.outcome.sent = false;

export const honest: {
    readonly sentOfWaiting: Types.Equals<Sent<"waiting">, false>;
    readonly sentOfWritten: Types.Equals<Sent<"written">, true>;
    readonly waitingEndsOneWay: Types.Equals<OutcomeFor<"waiting">["kind"], "unavailable">;
    readonly writtenEndsThreeWays: Types.Equals<
        OutcomeFor<"written">["kind"],
        "result" | "server-error" | "terminated"
    >;
    readonly unknownStateCannotEnd: Types.Equals<OutcomeFor<"waiting" | "written">, never>;
    readonly everyOutcomeIsCovered: Types.Equals<
        OutcomeFor<"waiting"> | OutcomeFor<"written">,
        Outcome
    >;
    readonly refusalIsUnsent: Types.Equals<(typeof allowed.refused)["outcome"]["sent"], false>;
    readonly terminationIsSent: Types.Equals<(typeof allowed.cut)["outcome"]["sent"], true>;
    readonly answerIsSent: Types.Equals<(typeof allowed.answer)["outcome"]["sent"], true>;
    readonly attemptKeepsOrigin: Types.Equals<
        typeof allowed.sent,
        WrittenCall<A, "user"> | undefined
    >;
    readonly handshakeGate: Types.Equals<WritableIn<"handshaking">, "internal" | "socket">;
    readonly readyGate: Types.Equals<WritableIn<"ready">, "user" | "internal" | "socket">;
    readonly unknownGate: Types.Equals<WritableIn<"handshaking" | "ready">, "internal" | "socket">;
    readonly cancelledUnsent: Types.Equals<
        Extract<Cancellation<A>, { readonly was: "waiting" }>["sent"],
        false
    >;
    readonly cancelledSent: Types.Equals<
        Extract<Cancellation<A>, { readonly was: "written" }>["sent"],
        true
    >;
    readonly userCallIsNeverIgnored: Types.Equals<
        Extract<Registration<A, "user">, { readonly ignored: unknown }>,
        never
    >;
    readonly internalCallIsRefusedForItsSocket: Types.Equals<
        Extract<Registration<A, "internal">, { readonly ignored: unknown }>["ignored"],
        "phase" | "generation"
    >;
    readonly userRegistration: Types.Equals<typeof ofTheUser, Registration<A, "user">>;
    readonly internalRegistration: Types.Equals<typeof ofTheHandshake, Registration<A, "internal">>;
    readonly evidenceNarrowsByStep: Types.Equals<
        Extract<Passed<A>, { readonly step: "restore" }>,
        Passed<A, "restore">
    >;
    readonly nextIsOneTicket: Types.Equals<ReturnType<typeof machine.next>, Ticket<A> | undefined>;
} = {
    sentOfWaiting: true,
    sentOfWritten: true,
    waitingEndsOneWay: true,
    writtenEndsThreeWays: true,
    unknownStateCannotEnd: true,
    everyOutcomeIsCovered: true,
    refusalIsUnsent: true,
    terminationIsSent: true,
    answerIsSent: true,
    attemptKeepsOrigin: true,
    handshakeGate: true,
    readyGate: true,
    unknownGate: true,
    cancelledUnsent: true,
    cancelledSent: true,
    userCallIsNeverIgnored: true,
    internalCallIsRefusedForItsSocket: true,
    userRegistration: true,
    internalRegistration: true,
    evidenceNarrowsByStep: true,
    nextIsOneTicket: true,
};

// ---- A record or a command cannot be made up (decision 31).

// @ts-expect-error a call record cannot be built outside the package: its witness is private
export const forgedCall: WaitingCall<A, "user"> = { id, origin: "user", request, step: undefined };

// @ts-expect-error a settle command comes only from a call in the right state
export const forgedSettle: SettleCommand<A> = {
    kind: "settle",
    id,
    outcome: { kind: "unavailable", sent: false, reason: "closed" },
    passed: undefined,
};

// ---- Nor can one be made by copying a real one and changing a field. A record and a command are
// ---- instances of private classes, and a copy made with a spread is not an instance.

const refusal = unavailable(userCall, "closed");

// @ts-expect-error a user call copied with its origin changed is not a call
export const relabelled = offer(owner, handshaking, { ...userCall, origin: "internal" });

// @ts-expect-error a refusal copied with an answer put in is not a settle command
export const reanswered: SettleCommand<A> = { ...refusal, outcome: allowed.answer.outcome };

// @ts-expect-error a settle command copied onto another call is not a settle command
export const retargeted: SettleCommand<A> = { ...refusal, id: written.id };

// @ts-expect-error a written call copied back into a waiting one is not a call
export const unwritten: WaitingCall<A> = { ...written, request };

// ---- Ids are made by the machine and do not mix (decisions 16 and 29).

// @ts-expect-error a number is not a call id
export const numberAsCallId = machine.cancel(1);

// @ts-expect-error a generation is not a call id
export const generationAsCallId = machine.cancel(generation);

// @ts-expect-error a call id is not a generation
export const callIdAsGeneration = machine.step({ kind: "socket-closed", generation: id });

// @ts-expect-error a caller does not choose the id of a call
export const chosenId = machine.register("internal", request, generation, "version", id);

// ---- A call of the handshake belongs to one socket (decisions 16 and 24).

// @ts-expect-error an internal call names the socket whose handshake made it
export const internalWithoutSocket = machine.register("internal", request);

// @ts-expect-error the socket is named by its generation, not by a call id
export const callIdAsSocket = machine.register("internal", request, id, "version");

// @ts-expect-error a user call waits for whichever socket is ready, and names none
export const userWithSocket = machine.register("user", request, generation);

// ---- Each input belongs to its phases (decision 16).

export const inPhase: InputIn<"connecting", A> = { kind: "socket-opened" };

// @ts-expect-error the handshake cannot finish before a socket opens
export const outOfPhase: InputIn<"connecting", A> = done;

export const sentWithoutSocket: InputIn<"connecting", A> = {
    // @ts-expect-error nothing is sent before a socket opens
    kind: "send-attempted",
    ticket,
    threw: false,
};

// @ts-expect-error a socket does not open twice without closing
export const openedTwice: InputIn<"ready", A> = { kind: "socket-opened" };

// @ts-expect-error the handshake does not finish twice
export const doneTwice: InputIn<"ready", A> = done;

// @ts-expect-error a closed machine accepts nothing
export const afterClose: InputIn<"closed", A> = { kind: "shutdown", reason: "closed" };

// @ts-expect-error an input from a socket names the generation of that socket
export const unnamedSocket = machine.step({ kind: "socket-closed" });

// @ts-expect-error a state without a socket has no generation to read
export const noGeneration = connecting.generation;

// @ts-expect-error only a closed machine has a reason for being closed
export const noReason = connecting.reason;

// @ts-expect-error a machine closes because the client closed or reconnecting gave up, nothing else
export const closedForDisconnect = machine.step({ kind: "shutdown", reason: "disconnected" });

declare const anyState: MachineState<A>;
export const whyClosed = anyState.phase === "closed" ? anyState.reason : undefined;

// ---- A user call is never unavailable for `disconnected`: it waits for the next socket.

// @ts-expect-error a user call that lost its socket is not refused: it waits for the next one
export const userDisconnected = unavailable(userCall, "disconnected");

// @ts-expect-error nor is a call whose origin is not known, as it may be a user call
export const unknownDisconnected = unavailable(anyCall, "disconnected");

declare const socketCall: WaitingCall<A, "socket">;
declare const anySettle: SettleCommand<A>;

/** The outcome of a settle command once its origin is checked. */
const unavailableOf = (command: SettleCommand<A>) =>
    command.origin === "user" && command.outcome.kind === "unavailable"
        ? command.outcome.reason
        : undefined;

export const narrowed: {
    readonly handshakeMayLoseItsSocket: Types.Equals<
        (typeof allowed2.internalCut)["outcome"]["reason"],
        UnavailableReason
    >;
    readonly userOnlyWhenClosed: Types.Equals<
        Exclude<ReturnType<typeof unavailableOf>, undefined>,
        ClosedReason
    >;
    readonly registrationRefusedOnlyWhenClosed: Types.Equals<
        Extract<Registration<A>, { readonly outcome: unknown }>["outcome"]["reason"],
        ClosedReason
    >;
    readonly coreClosesForTwoReasons: Types.Equals<
        Extract<Command<A>, { readonly kind: "close-socket" }>["reason"],
        "shutdown" | "send-failed"
    >;
    readonly anySettleHasEveryReason: Types.Equals<
        Extract<(typeof anySettle)["outcome"], { readonly kind: "unavailable" }>["reason"],
        UnavailableReason
    >;
    readonly boundRegistration: Types.Equals<typeof ofTheSocket, Registration<A, "socket">>;
    readonly boundIsRefusedForItsSocket: Types.Equals<
        Extract<Registration<A, "socket">, { readonly ignored: unknown }>["ignored"],
        "phase" | "generation"
    >;
} = {
    handshakeMayLoseItsSocket: true,
    userOnlyWhenClosed: true,
    registrationRefusedOnlyWhenClosed: true,
    coreClosesForTwoReasons: true,
    anySettleHasEveryReason: true,
    boundRegistration: true,
    boundIsRefusedForItsSocket: true,
};

// ---- A call bound to one socket, for a ping or a `query_cancel` (decision 20).

const ofTheSocket = machine.register("socket", request, generation);

export const allowed2 = {
    internalCut: unavailable(internalCall, "disconnected"),
    socketCut: unavailable(socketCall, "disconnected"),
    boundInHandshake: offer(owner, handshaking, socketCall),
};

// @ts-expect-error a bound call names the socket it is bound to
export const boundWithoutSocket = machine.register("socket", request);

// @ts-expect-error and it belongs to no step of the handshake
export const boundWithStep = machine.register("socket", request, generation, "version");

// @ts-expect-error a bound call of one machine is not bound to a socket of another
export const boundToForeignSocket = machine.register("socket", request, otherGeneration);

// ---- What a server error is read as is the machine's own (`Reply`).

declare const reading: ConnectionMachine<A, CallError>;

export const readReply = reading.step({
    kind: "reply",
    generation,
    id,
    // @ts-expect-error a machine that reads errors as `CallError` takes no error of another shape
    reply: { ok: false, error: 1 },
});
