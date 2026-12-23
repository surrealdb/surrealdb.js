/**
 * A call that carries a clean-up and is answered in the turn its caller stops waiting: the
 * machine settles it with its result, and the caller withdraws it without reading that result.
 * What the answer made on the server is then owned by nobody, so it is undone, once, as a late
 * answer is. A caller that read the result withdraws it without `unread`, and nothing is sent.
 */
import { describe, expect, test } from "bun:test";
import { type Connection, type Request, withConnection } from "@surrealdb/connection";
import { Driver, options } from "./drive.ts";

const connected = (body: <Owner>(driver: Driver<Owner>) => void) => (): void =>
    withConnection(options(), <Owner>(connection: Connection<Owner>) => {
        const driver = new Driver(connection);
        driver.connect();
        body(driver);
    });

const live: Request = { method: "live", params: ["person"] };
const kill = (answer: unknown): Request => ({ method: "kill", params: [answer] });

describe("a settled call withdrawn unread", () => {
    test(
        "its answer and its withdrawal in one turn send exactly one kill",
        connected((driver) => {
            const id = driver.call(live, { compensate: kill });
            driver.respond({ id: driver.frameOf(id).id, result: "live-1" });
            expect(driver.outcomes.get(id)).toMatchObject({ kind: "result", value: "live-1" });
            expect(driver.connection.cancel(id, "unread")).toEqual({ was: "settled" });
            driver.flush();
            const kills = driver.requestsFor("kill");
            expect(kills).toHaveLength(1);
            expect(kills[0]?.params).toEqual(["live-1"]);
            // A second withdrawal owes nothing.
            driver.connection.cancel(id, "unread");
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(1);
        }),
    );

    test(
        "a result that was read is not undone",
        connected((driver) => {
            const id = driver.call(live, { compensate: kill });
            driver.respond({ id: driver.frameOf(id).id, result: "live-1" });
            expect(driver.connection.cancel(id)).toEqual({ was: "settled" });
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(0);
        }),
    );

    test(
        "a failure has nothing to undo",
        connected((driver) => {
            const id = driver.call(live, { compensate: kill });
            driver.respond({
                id: driver.frameOf(id).id,
                error: { code: -32000, message: "There was a problem" },
            });
            driver.connection.cancel(id, "unread");
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(0);
        }),
    );

    test(
        "a result whose socket has gone is not undone on the next",
        connected((driver) => {
            const id = driver.call(live, { compensate: kill });
            driver.respond({ id: driver.frameOf(id).id, result: "live-1" });
            driver.drop();
            driver.connect();
            driver.connection.cancel(id, "unread");
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(0);
        }),
    );
});
