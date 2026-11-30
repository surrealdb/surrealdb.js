import { afterEach, describe, expect, test } from "bun:test";
import { type Surreal, Table } from "surrealdb";
import { connectFake, type FakeEngine } from "./__helpers__/mock-engine";

let opened: Surreal | undefined;

afterEach(async () => {
    await opened?.close();
    opened = undefined;
});

async function connect(options: Parameters<typeof connectFake>[0]) {
    const connected = await connectFake(options);
    opened = connected.db;
    return connected;
}

async function caught(promise: PromiseLike<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }

    throw new Error("Expected the promise to reject");
}

/** Takes the connection down, as an engine does while it reconnects */
function reconnecting(engine: FakeEngine): void {
    engine.emit("reconnecting");
}

describe("requestTimeoutIncludesWait", () => {
    test("by default a query waits for the connection however long it takes", async () => {
        const { db, engine } = await connect({ requestTimeout: 30 });
        reconnecting(engine);

        const settled = Promise.race([
            Promise.resolve(db.query("RETURN 1")).then(
                () => "answered",
                (error: Error) => error.name,
            ),
            Bun.sleep(120).then(() => "still waiting"),
        ]);

        expect(await settled).toBe("still waiting");
    });

    test("when set, a query still waiting for the connection times out", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const started = performance.now();
        const error = (await caught(db.query("RETURN 1"))) as Error;

        expect(error.name).toBe("TimeoutError");
        expect(performance.now() - started).toBeLessThan(500);
    });

    test("when set, a builder's own requestTimeout bounds the wait too", async () => {
        const { db, engine } = await connect({ requestTimeoutIncludesWait: true });
        reconnecting(engine);

        const error = (await caught(db.select(new Table("person")).requestTimeout(30))) as Error;

        expect(error.name).toBe("TimeoutError");
    });

    test("when set, a batch transaction still waiting for the connection times out", async () => {
        const { db, engine } = await connect({
            requestTimeout: 30,
            requestTimeoutIncludesWait: true,
        });
        reconnecting(engine);

        const error = (await caught(db.transaction(["RETURN 1"]))) as Error;

        expect(error.name).toBe("TimeoutError");
    });

    test("when set, a query made while connected is unaffected", async () => {
        const { db, engine } = await connect({
            requestTimeout: 200,
            requestTimeoutIncludesWait: true,
        });
        engine.respond = async () => [{ status: "OK", time: "1ms", result: "ok", type: "other" }];

        expect(await db.query("RETURN 1").collect()).toEqual(["ok"]);
    });
});
