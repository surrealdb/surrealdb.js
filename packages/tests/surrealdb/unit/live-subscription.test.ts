import { afterEach, describe, expect, test } from "bun:test";
import {
    ChannelIterator,
    type LiveMessage,
    LiveOverflowError,
    RecordId,
    type Surreal,
    SurrealError,
    Table,
    Uuid,
} from "surrealdb";
import { connectFake, type FakeEngine } from "./__helpers__/mock-engine";

let opened: Surreal | undefined;

afterEach(async () => {
    await opened?.close();
    opened = undefined;
});

const person = new Table("person");

/**
 * A fake engine which registers live queries under fresh ids, and hands the test a channel per id
 * to deliver notifications through.
 */
async function connectLive() {
    const { db, engine } = await connectFake();
    opened = db;

    const registered: Uuid[] = [];
    const feeds = new Map<string, ChannelIterator<LiveMessage>>();

    engine.respond = async (request) => {
        const text = String((request.params as unknown[] | undefined)?.[0] ?? "");

        if (text.startsWith("LIVE")) {
            const id = new Uuid(
                `018f0d5a-4d1c-7f1a-9c3e-${String(registered.length).padStart(12, "0")}`,
            );
            registered.push(id);
            return [{ status: "OK", time: "1ms", result: id, type: "live" }];
        }

        return [{ status: "OK", time: "1ms", result: null, type: "other" }];
    };

    engine.liveImpl = (id) => {
        const feed = new ChannelIterator<LiveMessage>();
        feeds.set(id.toString(), feed);
        return feed;
    };

    /** Delivers a notification for the most recently registered live query */
    const notify = (n: number, action: LiveMessage["action"] = "UPDATE") => {
        const id = registered.at(-1);
        if (!id) throw new Error("Nothing registered");
        const feed = feeds.get(id.toString());
        feed?.submit(
            action === "KILLED"
                ? { queryId: id, action: "KILLED" }
                : { queryId: id, action, recordId: new RecordId("person", n), value: { n } },
        );
    };

    return { db, engine, registered, notify };
}

async function read<T>(iterator: AsyncIterator<T>, count: number): Promise<T[]> {
    const values: T[] = [];
    for (let i = 0; i < count; i++) {
        const { value, done } = await iterator.next();
        if (done) break;
        values.push(value);
    }
    return values;
}

const values = (messages: LiveMessage[]) =>
    messages.map((m) => (m.action === "KILLED" ? "KILLED" : (m.value as { n: number }).n));

/** Lets the engine's notifications reach the subscription */
const settle = () => Bun.sleep(5);

describe("live subscriptions", () => {
    test("notifications which arrive before anything iterates are handed to the first reader", async () => {
        const { db, notify } = await connectLive();
        const subscription = await db.live(person);

        notify(1);
        notify(2);
        await settle();

        const iterator = subscription[Symbol.asyncIterator]();
        expect(values(await read(iterator, 2))).toEqual([1, 2]);
    });

    test("buffer(2) keeps the newest two for a reader which falls behind", async () => {
        const { db, notify } = await connectLive();
        const subscription = await db.live(person).buffer(2);
        const iterator = subscription[Symbol.asyncIterator]();

        for (const n of [1, 2, 3, 4]) notify(n);
        await settle();

        expect(values(await read(iterator, 2))).toEqual([3, 4]);
    });

    test('buffer(2, "error") hands over what it holds, then fails with LiveOverflowError', async () => {
        const { db, notify } = await connectLive();
        const subscription = await db.live(person).buffer(2, "error");
        const iterator = subscription[Symbol.asyncIterator]();

        for (const n of [1, 2, 3]) notify(n);
        await settle();

        expect(values(await read(iterator, 2))).toEqual([1, 2]);
        await expect(iterator.next()).rejects.toBeInstanceOf(LiveOverflowError);
    });

    test('buffer(2, "error") applies to notifications which arrive before anything iterates', async () => {
        const { db, notify } = await connectLive();
        const subscription = await db.live(person).buffer(2, "error");

        for (const n of [1, 2, 3]) notify(n);
        await settle();

        const iterator = subscription[Symbol.asyncIterator]();
        expect(values(await read(iterator, 2))).toEqual([1, 2]);
        await expect(iterator.next()).rejects.toBeInstanceOf(LiveOverflowError);
    });

    test("a KILLED which arrives before anything iterates is still delivered, last", async () => {
        const { db, notify } = await connectLive();
        const subscription = await db.live(person);

        notify(1);
        notify(0, "KILLED");
        await settle();

        const iterator = subscription[Symbol.asyncIterator]();
        expect(values(await read(iterator, 5))).toEqual([1, "KILLED"]);
        expect(subscription.isAlive).toBe(false);
    });

    test("a bad buffer is refused", async () => {
        const { db } = await connectLive();

        expect(() => db.live(person).buffer(0)).toThrow(SurrealError);
        expect(() => db.live(person).buffer(1.5)).toThrow(SurrealError);
        expect(() => db.live(person).buffer(2, "sometimes" as "error")).toThrow(SurrealError);
    });

    test("onResubscribe is told once the live query is registered again after a reconnect", async () => {
        const { db, engine, registered, notify } = await connectLive();
        const subscription = await db.live(person);
        const iterator = subscription[Symbol.asyncIterator]();
        let resubscribed = 0;
        const stop = subscription.onResubscribe(() => resubscribed++);

        reconnect(engine);
        await settle();

        expect(registered).toHaveLength(2);
        expect(resubscribed).toBe(1);

        // Notifications of the new registration reach the same reader
        notify(7);
        await settle();
        expect(values(await read(iterator, 1))).toEqual([7]);

        stop();
        reconnect(engine);
        await settle();
        expect(resubscribed).toBe(1);
    });

    test("an unmanaged subscription is never registered again", async () => {
        const { db } = await connectLive();
        const subscription = await db.liveOf(new Uuid("018f0d5a-4d1c-7f1a-9c3e-1d2b3c4d5e6f"));

        expect(typeof subscription.onResubscribe(() => {})).toBe("function");
    });
});

/** Re-establishes the connection, as an engine does after it dropped */
function reconnect(engine: FakeEngine): void {
    engine.emit("reconnecting");
    engine.emit("connected");
}
