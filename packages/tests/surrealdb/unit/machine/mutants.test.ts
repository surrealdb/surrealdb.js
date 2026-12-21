/**
 * The property must fail on a machine that breaks it. Each case copies `packages/connection/src`
 * to a directory of its own, changes one line of `machine.ts`, or of `connection.ts` or `live.ts`
 * for the property of the whole connection, loads the copy and runs the property against it. A
 * change that leaves the text as it was is an error of the test, not a pass: the line it names
 * must exist.
 *
 * This replaces the changes that were once shown to fail the property by hand.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Connection, Request, TransactionId, UserCallOptions } from "@surrealdb/connection";
import fc from "fast-check";
import { Driver, options, query } from "./drive.ts";
import { callsProperty, type Resending, type WithMachine } from "./property.ts";
import { type WithConnection, wholeProperty } from "./whole-property.ts";

const source = resolve(import.meta.dir, "../../../../connection/src");
const made: Array<string> = [];
afterAll(() => {
    for (const directory of made) rmSync(directory, { recursive: true, force: true });
});

/**
 * A copy of the machine with the `nth` occurrence of `from` replaced by `to`. The line must occur
 * exactly `occurs` times, so that a change in the machine cannot make a case change another line.
 */
const copy = async (
    name: "machine.ts" | "connection.ts" | "live.ts",
    from: string,
    to: string,
    nth: number,
    occurs: number,
): Promise<{ readonly withMachine: WithMachine; readonly withConnection: WithConnection }> => {
    const directory = mkdtempSync(join(tmpdir(), "machine-mutant-"));
    made.push(directory);
    cpSync(source, directory, { recursive: true });
    const file = join(directory, name);
    const text = readFileSync(file, "utf8");
    const found = from === "" ? 1 : text.split(from).length - 1;
    if (found !== occurs) {
        throw new Error(`${name} has ${found} of ${JSON.stringify(from)}, not ${occurs}`);
    }
    let at = -1;
    for (let index = 0; index < nth; index++) at = text.indexOf(from, at + 1);
    writeFileSync(file, `${text.slice(0, at)}${to}${text.slice(at + from.length)}`);
    return await import(join(directory, "index.ts"));
};

const mutant = async (from: string, to: string, nth = 1, occurs = 1): Promise<WithMachine> =>
    (await copy("machine.ts", from, to, nth, occurs)).withMachine;

const connectionMutant = async (
    from: string,
    to: string,
    file: "connection.ts" | "live.ts" = "connection.ts",
): Promise<WithConnection> => (await copy(file, from, to, 1, 1)).withConnection;

/**
 * True when the property finds a counterexample. The seed is fixed, so that the test gives the
 * same answer every time, and the runs go up to 20,000, ten times what the machine's own test
 * uses: the rarest of these mutants, measured over 40 seeds, took up to 1,975 runs to find and
 * once took more than 2,000. The search stops at the first counterexample.
 */
const refused = (
    withMachine: WithMachine,
    numRuns = 20_000,
    resending: Resending = "never",
): boolean => fc.check(callsProperty(withMachine, resending), { numRuns, seed: 31 }).failed;

const stale = 'if (input.generation !== now.generation) return ignored("generation");';

const cases: ReadonlyArray<{
    readonly breaks: string;
    readonly from: string;
    readonly to: string;
    readonly nth?: number;
    readonly occurs?: number;
    /** The property of a machine made to resend. */
    readonly resending?: Resending;
}> = [
    {
        // The fourth and fifth of five: the reply and the close of the ready phase.
        breaks: "a reply from an older socket is taken once ready",
        from: stale,
        to: "",
        nth: 4,
        occurs: 5,
    },
    {
        breaks: "a close from an older socket ends the open one's calls once ready",
        from: stale,
        to: "",
        nth: 5,
        occurs: 5,
    },
    {
        breaks: "a socket that ends leaves its written calls unsettled",
        from: "for (const call of written.values()) commands.push(terminated(call, reason));",
        to: "",
    },
    {
        breaks: "a shutdown before any socket leaves the waiting calls unsettled",
        from: "const commands = refuseUsers([], now.waiting, input.reason);",
        to: "const commands: Array<Command<Owner, E>> = [];",
    },
    {
        breaks: "the handshake finishes with one of its calls unanswered",
        from: 'if (now.written.size > 0 || now.due.size > 0) return ignored("unanswered");',
        to: "",
    },
    {
        breaks: "a reply to a call the machine does not hold is accepted",
        from: 'return ignored("unknown-call");',
        to: "return accepted([]);",
    },
    {
        // The identity of the ticket alone is not checked here: a ticket that is not the one
        // offered last names a call that is no longer due, which refuses it too. Both checks,
        // and the socket's, are removed together. A copy of a ticket is refused by its private
        // field, which `machine.test.ts` shows.
        breaks: "a ticket offered on an older socket is accepted on the next",
        from: "offered !== undefined &&\n        input.ticket === offered &&\n        isOf(input.ticket, owner) &&\n        input.ticket.generation === generation;",
        to: "isOf(input.ticket, owner);",
    },
    {
        breaks: "the handshake finishes without the evidence of every restore call",
        from: 'for (const id of now.restores) if (!restored.has(id)) return ignored("evidence");',
        to: "",
    },
    {
        breaks: "evidence that is not fresh finishes the handshake",
        from: 'if (!fresh(now, passed, step) || used.has(passed)) return ignored("evidence");',
        to: 'if (used.has(passed)) return ignored("evidence");',
    },
    {
        breaks: "user calls that never had their attempt are lost when the socket ends",
        from: "for (const [id, call] of now.due) waiting.set(id, call);",
        to: "",
    },
    {
        breaks: "a send that threw is not taken as the end of its socket",
        from: 'return closeReady(now, "send-failed");',
        to: "return accepted([]);",
    },
    {
        breaks: "a user call is told it was unavailable because its socket ended",
        from: "for (const [id, call] of now.due) waiting.set(id, call);",
        to: 'refuseOfSocket(commands, now.due, "disconnected");',
    },
    {
        breaks: "a call kept to be written again is terminated when its socket ends",
        from: "const held = again(call);",
        to: "const held = undefined;",
        resending: "resend",
    },
    {
        breaks: "a call written in a form that is never sent twice is kept anyway",
        from: "input.once !== true && ",
        to: "",
        resending: "resend",
    },
    {
        breaks: "a call is kept whatever its request",
        from: "resend(call.request)",
        to: "true",
        resending: "resend",
    },
    {
        breaks: "a call held to be written again is told at shutdown that it was never sent",
        from: 'call.state === "resent" ? abandoned(call, ended) : unavailable(call, reason)',
        to: "unavailable(call, reason)",
        resending: "resend",
    },
    {
        breaks: "a call held to be written again is withdrawn as one never sent",
        from: 'call.state === "resent" ? withdrawWritten(call) : withdrawWaiting(call)',
        to: "withdrawWaiting(call)",
        resending: "resend",
    },
    {
        // The second of two: the ready phase's.
        breaks: "a call bound to a socket is left unsettled when the socket ends",
        from: 'refuseOfSocket(commands, now.bound, "disconnected");',
        to: "",
        nth: 2,
        occurs: 2,
    },
    {
        // The second of two: the bound call's.
        breaks: "a call bound to an older socket is queued on the open one",
        from: 'if (generation !== state.generation) return notOpen("generation");',
        to: "",
        nth: 2,
        occurs: 2,
    },
];

describe("decision 31: the property refuses a machine that breaks it", () => {
    test("the machine as it is passes", async () => {
        const original = await mutant("", "");
        expect(refused(original, 2000)).toBe(false);
    });

    test("the machine made to resend, as it is, passes", async () => {
        const original = await mutant("", "");
        expect(refused(original, 2000, "resend")).toBe(false);
    });

    for (const { breaks, from, to, nth, occurs, resending } of cases) {
        test(`a machine where ${breaks} fails`, async () => {
            expect(refused(await mutant(from, to, nth, occurs), 20_000, resending)).toBe(true);
        });
    }
});

const wholeRefused = (withConnection: WithConnection, numRuns = 5_000): boolean =>
    fc.check(wholeProperty(withConnection), { numRuns, seed: 31 }).failed;

const connectionCases: ReadonlyArray<{
    readonly breaks: string;
    readonly from: string;
    readonly to: string;
    readonly file?: "connection.ts" | "live.ts";
}> = [
    {
        breaks: "the settle of a ping or a query_cancel reaches the driver",
        from: "ownSettled(command, purpose, at, out);\n                continue;",
        to: "ownSettled(command, purpose, at, out);",
    },
    {
        breaks: "a call whose frame cannot be made is reported, and left waiting",
        from: "const withdrawn = core.cancel(ticket.id);",
        to: 'const withdrawn = { was: "waiting" } as const;',
    },
    {
        breaks: "a socket the heartbeat takes for dead keeps its calls",
        from: 'const step = core.step({ kind: "socket-closed", generation });',
        to: "const step = { accepted: false } as const;",
    },
    {
        breaks: "the end of a stream does not end its call",
        from: "endStream(open.generation, command.id, { ok: true, value: undefined }, out);",
        to: "",
    },
    {
        breaks: "a socket speaks cbor whatever subprotocol the server picked",
        from: "dialect: dialectOf(options.codecs, input.protocol),",
        to: 'dialect: dialectOf(options.codecs, "cbor"),',
    },
    {
        breaks: "a live reader is woken again before it pulled",
        from: "if (reader.signalled) return [];",
        to: "",
        file: "live.ts",
    },
    {
        breaks: "a reader that leaves after its socket ended keeps the socket's router",
        from: 'const reader = readers.get(id);\n        if (reader === undefined) return ignored(ended ? "ended" : "unknown-reader");',
        to: 'if (ended) return ignored("ended");\n        const reader = readers.get(id);\n        if (reader === undefined) return ignored("unknown-reader");',
        file: "live.ts",
    },
    {
        breaks: "a pulled event is delivered to its reader again",
        from: "reader.buffer.length = 0;",
        to: "",
        file: "live.ts",
    },
];

describe("the property of the whole connection refuses a connection that breaks it", () => {
    test("the connection as it is passes", async () => {
        expect(wholeRefused(await connectionMutant("", ""), 1000)).toBe(false);
    });

    for (const { breaks, from, to, file } of connectionCases) {
        test(`a connection where ${breaks} fails`, async () => {
            expect(wholeRefused(await connectionMutant(from, to, file))).toBe(true);
        });
    }
});

/**
 * How many times a connection made to resend writes a call whose socket drops after its write:
 * once when the call is never written again, twice when it is.
 */
const writesOf = (
    withConnection: WithConnection,
    request: Request,
    callOptions?: UserCallOptions,
): number =>
    withConnection(
        { ...options(), resendPending: true },
        <Owner>(connection: Connection<Owner>) => {
            const driver = new Driver(connection);
            driver.connect();
            const made = connection.register("user", request, callOptions);
            if (!made.accepted) throw new Error("refused");
            driver.flush();
            driver.drop();
            driver.connect();
            return driver.sent.filter((frame) => frame.id === String(made.id)).length;
        },
    );

// type assertion: a transaction's id as the server's answer to `begin` makes one, for a frame
const transaction = "018f0b50-6a2d-7000-8000-0000000000bb" as TransactionId;

const resendCases: ReadonlyArray<{
    readonly breaks: string;
    readonly from: string;
    readonly to: string;
    readonly request: Request;
    readonly callOptions?: UserCallOptions;
}> = [
    {
        breaks: "a call with a compensation is written again",
        from: "once: input.write.streamed || compensations.has(ticket.id),",
        to: "once: input.write.streamed,",
        request: query,
        callOptions: { compensate: () => ({ method: "query", params: ["KILL $id"] }) },
    },
    {
        breaks: "a streamed query is written again",
        from: "once: input.write.streamed || compensations.has(ticket.id),",
        to: "once: compensations.has(ticket.id),",
        request: query,
        callOptions: { stream: { requested: true, inTransaction: false, configured: true } },
    },
    {
        breaks: "a call of a transaction is written again",
        from: "request.txn === undefined && ",
        to: "",
        request: { method: "query", params: ["RETURN 1"], txn: transaction },
    },
    {
        breaks: "a refresh is written again after the restore may have spent its token",
        from: '"refresh",',
        to: "",
        request: { method: "refresh", params: [{ refresh: "a.refresh.token" }] },
    },
];

describe("the resend tests refuse a connection that writes again what it must not", () => {
    test("the connection as it is writes a plain query again, and none of these", async () => {
        const original = await connectionMutant("", "");
        expect(writesOf(original, query)).toBe(2);
        for (const { request, callOptions } of resendCases) {
            expect(writesOf(original, request, callOptions)).toBe(1);
        }
    });

    for (const { breaks, from, to, request, callOptions } of resendCases) {
        test(`a connection where ${breaks} fails`, async () => {
            expect(writesOf(await connectionMutant(from, to), request, callOptions)).toBe(2);
        });
    }
});
