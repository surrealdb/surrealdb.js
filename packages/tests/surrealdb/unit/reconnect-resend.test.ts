import { afterEach, describe, expect, test } from "bun:test";
import { CallTerminatedError, ConnectionUnavailableError, WebSocketEngine } from "surrealdb";
import { MockSocket, mockContext, mockState } from "./__helpers__/mock-socket";

let engine: WebSocketEngine | undefined;

afterEach(async () => {
    await engine?.close();
    engine = undefined;
    MockSocket.reset();
});

type ReconnectOption = Parameters<typeof mockState>[0];

/** Opens an engine against the mocked socket and waits until it is connected. */
async function openEngine(reconnect: ReconnectOption): Promise<WebSocketEngine> {
    const opened = new WebSocketEngine(mockContext({ streaming: false }));
    engine = opened;

    const connected = nextConnected(opened);
    opened.open(mockState(reconnect));
    await connected;

    return opened;
}

function nextConnected(opened: WebSocketEngine): Promise<void> {
    return new Promise<void>((resolve) => {
        const unsubscribe = opened.subscribe("connected", () => {
            unsubscribe();
            resolve();
        });
    });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }

    throw new Error("Expected the promise to reject");
}

/** Drops the current socket and waits for the engine to open the next one, then readies it. */
async function reconnect(opened: WebSocketEngine): Promise<MockSocket> {
    const reconnected = nextConnected(opened);
    MockSocket.current.close();
    await reconnected;
    opened.ready();
    return MockSocket.current;
}

describe("reconnect resend", () => {
    test("by default a written call is sent again on the next socket", async () => {
        const opened = await openEngine({ resendPending: true });
        const pending = opened.send({ method: "query", params: ["UPDATE a SET n += 1"] });
        pending.catch(() => {});

        const next = await reconnect(opened);

        expect(next.requestsFor("query")).toHaveLength(1);
    });

    test("with resendPending false a written call fails, saying it was sent", async () => {
        const opened = await openEngine({ resendPending: false });
        const outcome = caught(opened.send({ method: "query", params: ["UPDATE a SET n += 1"] }));

        const next = await reconnect(opened);
        const error = await outcome;

        expect(error).toBeInstanceOf(CallTerminatedError);
        expect((error as CallTerminatedError).sent).toBe(true);
        expect(next.requestsFor("query")).toHaveLength(0);
    });

    test("with resendPending false a call queued while disconnected is still sent", async () => {
        const opened = await openEngine({
            resendPending: false,
            retryDelay: 20,
            retryDelayMax: 20,
        });

        const reconnected = nextConnected(opened);
        MockSocket.current.close();

        // Made while the engine waits to reconnect, so never written to the socket which dropped
        await Bun.sleep(1);
        const queued = opened.send({ method: "query", params: ["RETURN 1"] });
        queued.catch(() => {});

        await reconnected;
        opened.ready();

        expect(MockSocket.current.requestsFor("query")).toHaveLength(1);
    });

    test("a call ended by a closed connection says whether it was written", async () => {
        const opened = await openEngine(false);
        const written = caught(opened.send({ method: "query", params: ["RETURN 1"] }));

        MockSocket.current.close();

        const error = (await written) as CallTerminatedError;
        expect(error).toBeInstanceOf(CallTerminatedError);
        expect(error.sent).toBe(true);
    });

    test("a call refused for want of a connection was never sent", async () => {
        const opened = new WebSocketEngine(mockContext());
        const error = (await caught(opened.send({ method: "ping" }))) as ConnectionUnavailableError;

        expect(error).toBeInstanceOf(ConnectionUnavailableError);
        expect(error.sent).toBe(false);
    });
});
