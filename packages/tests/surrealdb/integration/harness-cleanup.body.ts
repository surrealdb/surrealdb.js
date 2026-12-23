/**
 * The body of the two fixtures `harness-cleanup.test.ts` runs together in a `bun test` of their
 * own, so that the second file uses the harness after the first has: each starts the harness's
 * server, appends its process id to `HARNESS_PID_FILE`, then passes, fails or waits to be
 * interrupted, as `HARNESS_ENDING` says. None of the three is a test of its own: no name has
 * `.test.`.
 */
import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { server, stopAfterFile } from "./harness.ts";

export const define = (): void => {
    stopAfterFile();
    test("the harness's server, ending as told", async () => {
        const started = await server();
        const file = process.env.HARNESS_PID_FILE;
        if (file === undefined) throw new Error("HARNESS_PID_FILE is not set");
        appendFileSync(file, `${started.pid}\n`);
        const ending = process.env.HARNESS_ENDING;
        if (ending === "interrupted") await Bun.sleep(60_000);
        expect(ending).toBe("passed");
    }, 70_000);
};
