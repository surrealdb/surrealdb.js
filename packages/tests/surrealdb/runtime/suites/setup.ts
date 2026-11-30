/**
 * Before any test file loads, under Node: sets the global `Bun` that the suites read
 * (`Bun.spawn`, `Bun.sleep`, …) to the adapter of `bun.ts`, and skips each test of
 * `bun-only.ts`, with its reason.
 */
import { beforeEach, type Task } from "vitest";
import * as Bun from "./bun.ts";
import { bunOnlyTargets, bunOnlyTests } from "./bun-only.ts";

Object.defineProperty(globalThis, "Bun", { value: Bun, configurable: true });

beforeEach((context) => {
    const file = context.task.file.name;
    const titles: Array<string> = [];
    for (let task: Task | undefined = context.task; task !== undefined; task = task.suite) {
        if (task.name !== file) titles.unshift(task.name);
    }
    // The key of the test, and of each `describe` it is in.
    const keys = titles.map((_, index) => [file, ...titles.slice(0, index + 1)].join(" > "));
    const target = [...bunOnlyTargets].find(([suffix]) =>
        titles.some((title) => title.endsWith(suffix)),
    );
    const reason =
        keys.map((key) => bunOnlyTests.get(key)).find((each) => each !== undefined) ?? target?.[1];
    if (reason !== undefined) context.skip(`Bun only: ${reason}`);
});
