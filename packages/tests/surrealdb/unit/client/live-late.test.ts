/**
 * A live registration carries what undoes it if its answer comes after the deadline: the `KILL`
 * of the query the answer names, on the registration's session. A `KILL` carries none.
 */
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { closed, isKill, isLive, person, setup, thenEnd, uuids } from "./live-fakes.ts";

describe("a live registration answered late", () => {
    test("its call carries the KILL of the query the answer names, on its session", async () => {
        const { transport, session, operations, provide } = setup([thenEnd([], closed("killed"))]);
        await Effect.runPromise(provide(operations.live(person)));
        const registration = transport.calls.find(isLive);
        const late = uuids[1];
        const undo = registration?.compensate?.([{ status: "OK", result: late, time: "" }]);
        expect(undo?.params[0]).toBe("KILL $uuid");
        expect(Reflect.get(Object(undo?.params[1]), "uuid")).toBe(late);
        expect(undo?.session).toBe(session);
        expect(transport.calls.filter(isKill).every((each) => each.compensate === undefined)).toBe(
            true,
        );
    });
});
