/**
 * A scripted server behind fake sockets. It decodes every frame the client writes and lets the
 * test answer it, or answers the handshake's `version` by itself.
 */
import { CborCodec, RecordId, Uuid } from "@surrealdb/sqon";
import type { Dial } from "../../../../sdk/src/internal/socket.ts";
import { type FakeSocket, recorder } from "./fake-socket.ts";

const codec = new CborCodec({});

export interface Received {
    readonly socket: FakeSocket;
    readonly id: number;
    /** The id as the client wrote it, which the server echoes. */
    readonly wireId: unknown;
    readonly session: unknown;
    /** The transaction the request was sent in, as the wire carries it. */
    readonly txn: unknown;
    readonly method: string;
    readonly params: unknown;
}

export interface ServerScript {
    /** Optionally refuse a call immediately with the given RPC error. */
    readonly refuse?: (request: Received) => unknown;
    /** What each new socket does, by its index: open on `cbor`, refuse, or wait. */
    readonly sockets?: (index: number) => FakeSocket["script"];
    /** The version the server reports, or `undefined` to leave `version` unanswered. */
    readonly version?: string | undefined;
}

/** What a test holds of the server. */
export interface FakeServer {
    readonly dial: Dial;
    readonly sockets: Array<FakeSocket>;
    readonly received: Array<Received>;
    /** The requests of this method not yet answered, in the order they came. */
    readonly pending: (method: string) => Array<Received>;
    readonly result: (request: Received, value: unknown) => void;
    readonly error: (request: Received, error: unknown) => void;
    /** One frame of a streamed query. The request stays pending until its `end`. */
    readonly frame: (request: Received, result: Record<string, unknown>) => void;
    /** A live notification of the query `id` on `socket`. */
    readonly notify: (
        socket: FakeSocket,
        id: string,
        action: "CREATE" | "UPDATE" | "DELETE" | "KILLED",
        value?: Record<string, unknown>,
    ) => void;
    /** Sends bytes the client cannot read. */
    readonly garble: (socket: FakeSocket) => void;
}

export const fakeServer = (script: ServerScript = {}): FakeServer => {
    const { dial, sockets, on } = recorder();
    const received: Array<Received> = [];
    const answered = new Set<Received>();
    const version = "version" in script ? script.version : "surrealdb-2.2.2";

    const reply = (request: Received, body: Record<string, unknown>): void => {
        answered.add(request);
        request.socket.emit("message", { data: codec.encode({ id: request.wireId, ...body }) });
    };

    on((socket) => {
        socket.script = script.sockets?.(sockets.length - 1) ?? { open: "cbor" };
        socket.onSend = (frame) => {
            const decoded = codec.decode<Record<string, unknown>>(frame);
            const request: Received = {
                socket,
                id: Number(decoded.id),
                wireId: decoded.id,
                session: decoded.session,
                txn: decoded.txn,
                method: String(decoded.method),
                params: decoded.params,
            };
            received.push(request);
            const error = script.refuse?.(request);
            if (error !== undefined) return reply(request, { error });
            // Answered from inside `send`: the section takes it as an input of its own.
            if (request.method === "version" && version !== undefined) {
                reply(request, { result: version });
            }
        };
    });

    return {
        dial,
        sockets,
        received,
        /** The requests of this method not yet answered, in the order they came. */
        pending: (method: string): Array<Received> =>
            received.filter((request) => request.method === method && !answered.has(request)),
        result: (request: Received, value: unknown): void => reply(request, { result: value }),
        error: (request: Received, error: unknown): void => reply(request, { error }),
        /** One frame of a streamed query. The request stays pending until its `end`. */
        frame: (request: Received, result: Record<string, unknown>): void => {
            if (result.stream === "end") answered.add(request);
            request.socket.emit("message", {
                data: codec.encode({ id: request.wireId, result }),
            });
        },
        /** A live notification of the query `id` on `socket`. */
        notify: (
            socket: FakeSocket,
            id: string,
            action: "CREATE" | "UPDATE" | "DELETE" | "KILLED",
            value: Record<string, unknown> = {},
        ): void =>
            socket.emit("message", {
                data: codec.encode({
                    result:
                        action === "KILLED"
                            ? { id: new Uuid(id), action }
                            : {
                                  id: new Uuid(id),
                                  action,
                                  record: new RecordId("person", "one"),
                                  result: value,
                              },
                }),
            }),
        /** Sends bytes the client cannot read. */
        garble: (socket: FakeSocket): void =>
            socket.emit("message", { data: new Uint8Array([0xff, 0xff, 0xff]).buffer }),
    };
};

/** Answers every pending request of `method` with `value`. */
export const answer = (server: FakeServer, method: string, value: unknown): void => {
    for (const request of server.pending(method)) server.result(request, value);
};
