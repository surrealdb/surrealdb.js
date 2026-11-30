/**
 * Type tests of the synchronous section (decision 18), over the whole connection. Nothing here runs.
 */
import type { Generation, Request } from "@surrealdb/connection";
import type * as Effect from "effect/Effect";
import type { Section, Sink } from "../../../../sdk/src/internal/section.ts";

declare const section: Section;
declare const request: Request;
declare const generation: Generation;
declare const later: Effect.Effect<void>;
declare const sink: Sink;

// ---- What is allowed.

export const inTurn: Sink["command"] = () => undefined;

export const userCall = (): void => {
    const registration = section.register("user", request);
    if (!registration.accepted && "outcome" in registration) {
        const sent: false = registration.outcome.sent;
        void sent;
    }
};

// ---- Every command is applied in the step's own turn.

// @ts-expect-error an async send would hand the frame to the socket after the step had reported it
export const asyncSend: Sink["send"] = async () => ({ kind: "returned" });

// @ts-expect-error a command that returns an Effect leaves the Deferred for whoever runs it
export const deferredSettle: Sink["command"] = () => later;

// @ts-expect-error a refusal that returns an Effect fails the call after the turn it was withdrawn in
export const deferredRefusal: Sink["refused"] = () => later;

// ---- The connection is reached through the section alone.

// @ts-expect-error the section has no `step`: an input goes through `input`, which applies it
export const bypass = section.step({ kind: "socket-opened" });

// @ts-expect-error the section has no `next`: only the section takes a write, and reports its attempt
export const takeWrite = section.next();

// ---- A user call is never refused for its phase or its socket.

export const userIsNeverIgnored = (): void => {
    const registration = section.register("user", request);
    // @ts-expect-error a user call waits instead: its registration has no `ignored`
    if (!registration.accepted) void registration.ignored;
};

// @ts-expect-error a call of the handshake names its socket
export const internalWithoutSocket = section.register("internal", request);

// @ts-expect-error a call of the handshake names its step, which its evidence is for
export const internalWithoutStep = section.register("internal", request, generation);

export const internalCall = section.register("internal", request, generation, "version");

// @ts-expect-error a user call does not name a socket: it waits for whichever is ready
export const userWithSocket = section.register("user", request, generation);

export const unused = sink;
