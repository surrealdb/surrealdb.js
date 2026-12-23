import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConnectionUnavailableError, Surreal } from "surrealdb";
import { rejection } from "./__helpers__/mock-client";
import { FakeEngine } from "./__helpers__/mock-engine";
import { MockSocket } from "./__helpers__/mock-socket";

/** Sockets whose peer has not acknowledged the close frame, so `close` has not fired yet */
let closing: StalledSocket[] = [];

/** A socket which stays in `CLOSING` until the test lets it finish */
class StalledSocket extends MockSocket {
    override close(): void {
        if (this.readyState >= MockSocket.CLOSING) return;
        this.readyState = MockSocket.CLOSING;
        closing.push(this);
    }

    finish(): void {
        super.close();
    }
}

async function flush(): Promise<void> {
    for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Lets every socket which is closing finish, and the driver react to it */
async function finishClosing(): Promise<void> {
    for (const socket of closing.splice(0)) socket.finish();
    await flush();
}

/** Whether a promise has settled by now */
async function settled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    const settle = () => {
        done = true;
    };
    promise.then(settle, settle);
    await flush();
    return done;
}

describe("connect() during a pending close()", () => {
    let db: Surreal;

    beforeEach(() => {
        closing = [];
        MockSocket.reset();
        MockSocket.handler = (socket, { id, method }) => {
            socket.respond({ id, result: method === "version" ? "surrealdb-3.0.0" : null });
        };
        db = new Surreal({ websocketImpl: StalledSocket as unknown as typeof WebSocket });
    });

    afterEach(async () => {
        const closed = db.close();
        await finishClosing();
        await closed;
        MockSocket.reset();
    });

    const connect = () => db.connect("ws://localhost:8000", { reconnect: false });

    test("is not reported as connected once requests are refused", async () => {
        await connect();
        const closed = db.close();

        expect(await rejection(db.version())).toBeInstanceOf(ConnectionUnavailableError);
        expect(db.isConnected).toBe(false);
        expect(db.status).toBe("disconnected");
        expect(await rejection(db.ready)).toBeInstanceOf(ConnectionUnavailableError);

        await finishClosing();
        await closed;
    });

    test("every close() resolves only once the socket has closed", async () => {
        let events = 0;
        db.subscribe("disconnected", () => events++);
        await connect();

        const first = db.close();
        const second = db.close();

        expect(await settled(first)).toBe(false);
        expect(await settled(second)).toBe(false);

        await finishClosing();
        await Promise.all([first, second]);
        expect(events).toBe(1);
    });

    test("connect() waits for the old socket and stays connected", async () => {
        await connect();
        const closed = db.close();
        const connected = connect();
        await flush();

        expect(db.status).toBe("connecting");
        expect(MockSocket.sockets.length).toBe(1);

        await finishClosing();
        await Promise.all([closed, connected]);

        expect(MockSocket.sockets.length).toBe(2);
        expect(db.status).toBe("connected");
        expect(String((await db.version()).version)).toBe("surrealdb-3.0.0");
    });

    test("a socket closed while it was opening does not end the next connection", async () => {
        const refused = rejection(connect());
        while (MockSocket.sockets.length === 0) await Promise.resolve();
        expect(MockSocket.current.readyState).toBe(MockSocket.CONNECTING);

        await db.close();
        await refused;
        await connect();
        expect(db.status).toBe("connected");

        // The first socket only reports that it closed now
        await finishClosing();

        expect(db.status).toBe("connected");
        expect(String((await db.version()).version)).toBe("surrealdb-3.0.0");
    });
});

test("events of a replaced engine do not reach the current connection", async () => {
    const engines: FakeEngine[] = [];
    const db = new Surreal({
        engines: {
            fake: (context) => {
                const engine = new FakeEngine(context);
                engines.push(engine);
                return engine;
            },
        },
    });

    await db.connect("fake://", { versionCheck: false });
    await db.connect("fake://", { versionCheck: false });

    const events: string[] = [];
    db.subscribe("disconnected", () => events.push("disconnected"));
    db.subscribe("reconnecting", () => events.push("reconnecting"));
    db.subscribe("error", () => events.push("error"));

    engines[0].emit("reconnecting");
    engines[0].emit("error", new Error("late"));
    engines[0].emit("disconnected");

    expect(events).toEqual([]);
    expect(db.status).toBe("connected");

    await db.close();
    expect(events).toEqual(["disconnected"]);
});
