/**
 * A clean-up the server refuses with a transaction conflict did nothing, so the machine sends it
 * again on its socket, a bounded number of times (decision 21: bounded). Any other answer ends it
 * at once: a success, another refusal, or the last conflict. A clean-up whose socket ended is not
 * sent on the next.
 */
import { describe, expect, test } from "bun:test";
import {
    CLEANUP_ATTEMPTS,
    type Connection,
    type Request,
    withConnection,
} from "@surrealdb/connection";
import { Driver, options } from "./drive.ts";

const connected = (body: <Owner>(driver: Driver<Owner>) => void) => (): void =>
    withConnection(options(), <Owner>(connection: Connection<Owner>) => {
        const driver = new Driver(connection);
        driver.connect();
        body(driver);
    });

const live: Request = { method: "query", params: ["LIVE SELECT * FROM person"] };
const kill = (answer: unknown): Request => ({ method: "kill", params: [answer] });

/** The server's refusal of a call by a transaction conflict, as the error of the call. */
const conflict = {
    code: -32000,
    message: "Transaction conflict: Resource busy",
    kind: "Query",
    details: { kind: "TransactionConflict" },
};

/** The same refusal as the error of the one statement of a query's answer. */
const conflictedStatement = [
    {
        status: "ERR",
        result: "Transaction conflict: Resource busy",
        kind: "Query",
        details: { kind: "TransactionConflict" },
    },
];

/** A registration withdrawn after it was written, whose answer then comes late. */
const answeredLate = <Owner>(driver: Driver<Owner>): void => {
    const id = driver.call(live, { compensate: kill });
    const frame = driver.frameOf(id);
    expect(driver.connection.cancel(id)).toMatchObject({ was: "written" });
    driver.respond({ id: frame.id, result: "live-1" });
};

/** The server answers each `kill` with what `answers` gives for its attempt, from the first. */
const killAnswers = <Owner>(
    driver: Driver<Owner>,
    answers: (attempt: number) => Readonly<Record<string, unknown>>,
): void => {
    let attempt = 0;
    driver.serve((frame, reply) => {
        if (frame.method !== "kill") return;
        attempt += 1;
        reply({ id: frame.id, ...answers(attempt) });
    });
};

describe("a clean-up refused with a transaction conflict", () => {
    test(
        "the late answer's kill refused with a conflict is sent a second time",
        connected((driver) => {
            killAnswers(driver, (attempt) =>
                attempt === 1 ? { error: conflict } : { result: [{ status: "OK", result: null }] },
            );
            answeredLate(driver);
            const kills = driver.requestsFor("kill");
            expect(kills).toHaveLength(2);
            expect(kills[1]?.params).toEqual(["live-1"]);
            // Each is a call of its own.
            expect(kills[0]?.id).not.toBe(kills[1]?.id);
        }),
    );

    test(
        "a conflict in the statement of a query's answer is a refusal too",
        connected((driver) => {
            killAnswers(driver, (attempt) =>
                attempt === 1
                    ? { result: conflictedStatement }
                    : { result: [{ status: "OK", result: null }] },
            );
            answeredLate(driver);
            expect(driver.requestsFor("kill")).toHaveLength(2);
        }),
    );

    test(
        `it is sent at most ${CLEANUP_ATTEMPTS} times`,
        connected((driver) => {
            killAnswers(driver, () => ({ error: conflict }));
            answeredLate(driver);
            expect(CLEANUP_ATTEMPTS).toBeGreaterThan(1);
            expect(driver.requestsFor("kill")).toHaveLength(CLEANUP_ATTEMPTS);
        }),
    );

    test(
        "a success, or a refusal that is not a conflict, is not sent again",
        connected((driver) => {
            killAnswers(driver, () => ({ result: [{ status: "OK", result: null }] }));
            answeredLate(driver);
            expect(driver.requestsFor("kill")).toHaveLength(1);
            killAnswers(driver, () => ({
                error: { code: -32000, message: "Transaction conflict", kind: "Internal" },
            }));
            answeredLate(driver);
            expect(driver.requestsFor("kill")).toHaveLength(2);
        }),
    );

    test(
        "the kill of a result withdrawn unread is sent again too",
        connected((driver) => {
            killAnswers(driver, (attempt) =>
                attempt === 1 ? { error: conflict } : { result: [{ status: "OK", result: null }] },
            );
            const id = driver.call(live, { compensate: kill });
            driver.respond({ id: driver.frameOf(id).id, result: "live-1" });
            expect(driver.connection.cancel(id, "unread")).toEqual({ was: "settled" });
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(2);
        }),
    );

    test(
        "a refused kill whose socket ended is not sent on the next",
        connected((driver) => {
            answeredLate(driver);
            const [first] = driver.requestsFor("kill");
            if (first === undefined) throw new Error("no kill");
            driver.drop();
            driver.connect();
            driver.flush();
            expect(driver.requestsFor("kill")).toHaveLength(1);
        }),
    );
});
