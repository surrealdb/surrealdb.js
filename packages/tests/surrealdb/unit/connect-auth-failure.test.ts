import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ServerError, Surreal } from "surrealdb";
import { rejection } from "./__helpers__/mock-client";
import { MockSocket } from "./__helpers__/mock-socket";

/** A socket whose peer does not acknowledge the close frame until the test lets it */
class StalledSocket extends MockSocket {
    override close(): void {
        if (this.readyState < MockSocket.CLOSING) this.readyState = MockSocket.CLOSING;
    }

    finish(): void {
        super.close();
    }
}

describe("connect() with rejected authentication", () => {
    beforeEach(() => {
        MockSocket.reset();
        MockSocket.handler = (socket, { id, method }) => {
            if (method === "authenticate") {
                socket.respond({
                    id,
                    error: { code: -32000, message: "There was a problem with authentication" },
                });
                return;
            }

            socket.respond({ id, result: method === "version" ? "surrealdb-3.0.0" : null });
        };
    });

    afterEach(() => MockSocket.reset());

    const connect = (db: Surreal) =>
        db.connect("ws://localhost:8000", { authentication: () => "rejected" });

    test("rejects when the socket closes", async () => {
        const db = new Surreal({ websocketImpl: MockSocket as unknown as typeof WebSocket });

        expect(await rejection(connect(db))).toBeInstanceOf(ServerError);
        expect(db.status).toBe("disconnected");
    });

    test("rejects without waiting for the socket to close", async () => {
        const db = new Surreal({ websocketImpl: StalledSocket as unknown as typeof WebSocket });
        const events: string[] = [];
        db.subscribe("error", () => events.push("error"));
        db.subscribe("disconnected", () => events.push("disconnected"));

        expect(await rejection(connect(db))).toBeInstanceOf(ServerError);
        expect(db.status).toBe("disconnected");
        expect(await rejection(db.ready)).toBeInstanceOf(ServerError);
        expect(events).toEqual(["error", "disconnected"]);
    });

    test("can connect as a guest while the rejected socket is still closing", async () => {
        const db = new Surreal({ websocketImpl: StalledSocket as unknown as typeof WebSocket });
        const events: string[] = [];

        await rejection(connect(db));
        const rejected = MockSocket.current as StalledSocket;
        db.subscribe("error", () => events.push("error"));
        db.subscribe("disconnected", () => events.push("disconnected"));

        await db.connect("ws://localhost:8000");
        expect(MockSocket.current).not.toBe(rejected);

        rejected.finish();
        await Bun.sleep(1);

        expect(events).toEqual([]);
        expect(db.status).toBe("connected");
        expect(String((await db.version()).version)).toBe("surrealdb-3.0.0");
    });
});
