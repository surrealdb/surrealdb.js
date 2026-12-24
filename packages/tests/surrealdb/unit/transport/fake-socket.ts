/**
 * A socket for the transport's tests. It does what a test tells it to, and records what the
 * adapter did to it: the listeners it holds, the frames sent and the calls of `close`.
 */
import type {
    Dial,
    SocketEvent,
    SocketEventType,
    SocketLike,
} from "../../../../sdk/src/internal/socket.ts";

export class FakeSocket implements SocketLike {
    readonly url: string;
    readonly offer: ReadonlyArray<string>;
    protocol = "";
    readyState = 0;
    binaryType = "blob";
    readonly sent: Array<Uint8Array> = [];
    closes = 0;
    /** When set, `send` throws this. */
    failSend: unknown;
    /** Called inside `send`, before it records the frame: a test can re-enter from here. */
    onSend: ((frame: Uint8Array) => void) | undefined;
    readonly listeners = new Map<SocketEventType, Set<(event: SocketEvent) => void>>();
    /**
     * What the socket does once the adapter has added its last listener: open on a subprotocol,
     * refuse, or nothing until the test says.
     */
    script: { readonly open: string } | "refuse" | "manual" = "manual";

    constructor(url: string, offer: ReadonlyArray<string>) {
        this.url = url;
        this.offer = offer;
    }

    send(data: ArrayBuffer): void {
        if (this.failSend !== undefined) throw this.failSend;
        const bytes = new Uint8Array(data);
        this.onSend?.(bytes);
        this.sent.push(bytes);
    }

    close(): void {
        this.closes += 1;
        // A real socket goes to CLOSING and reports `close` later, if ever. This one never does
        // unless the test says so.
        this.readyState = 2;
    }

    addEventListener(type: SocketEventType, listener: (event: SocketEvent) => void): void {
        let set = this.listeners.get(type);
        if (set === undefined) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
        // The adapter adds `message` last. Then every listener is in place.
        if (type === "message") {
            const script = this.script;
            if (script === "refuse") this.refuse();
            else if (script !== "manual") this.accept(script.open);
        }
    }

    removeEventListener(type: SocketEventType, listener: (event: SocketEvent) => void): void {
        this.listeners.get(type)?.delete(listener);
    }

    /** How many listeners the socket holds, of every type. */
    get listening(): number {
        let count = 0;
        for (const set of this.listeners.values()) count += set.size;
        return count;
    }

    emit(type: SocketEventType, event: SocketEvent = {}): void {
        for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    }

    /** Opens the socket on `protocol`, as the server picked it. */
    accept(protocol: string = this.offer[0] ?? ""): void {
        this.protocol = protocol;
        this.readyState = 1;
        this.emit("open");
    }

    /** Fails the handshake, as a browser reports it: an error, then a close. */
    refuse(): void {
        this.readyState = 3;
        this.emit("error");
        this.emit("close", { code: 1006 });
    }
}

/** A dial that records every socket it makes and lets the test drive each. */
export const recorder = (): {
    readonly dial: Dial;
    readonly sockets: Array<FakeSocket>;
    /** Calls `then` with each socket as it is made, in the same turn, before any listener. */
    on: (then: (socket: FakeSocket) => void) => void;
} => {
    const sockets: Array<FakeSocket> = [];
    let hook: ((socket: FakeSocket) => void) | undefined;
    return {
        sockets,
        dial: (url, offer) => {
            const socket = new FakeSocket(url, offer);
            sockets.push(socket);
            hook?.(socket);
            return socket;
        },
        on: (then) => {
            hook = then;
        },
    };
};
