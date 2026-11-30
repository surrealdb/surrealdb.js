/**
 * The members of vitest that `bun-test.ts` takes, for a test file bundled into a page
 * (`bun run v3:runtime:chromium:suites`): `describe`, `test`, the hooks and `vi.spyOn`, run in
 * order by `run`, and vitest's own `expect` (`@vitest/expect` on chai, at the version the script
 * pins). A bundle of one test file holds one copy of this module; the page calls `run` once.
 */

import {
    getState,
    JestAsymmetricMatchers,
    JestChaiExpect,
    JestExtend,
    setState,
} from "@vitest/expect";
import { spyOn } from "@vitest/spy";
import * as chai from "chai";

chai.use(JestExtend);
chai.use(JestChaiExpect);
chai.use(JestAsymmetricMatchers);

type Body = () => unknown;
type Hook = () => unknown;

interface Test {
    readonly name: string;
    readonly body: Body | undefined;
    readonly timeout: number;
}

interface Suite {
    readonly name: string;
    readonly tests: Array<Test | Suite>;
    readonly beforeAll: Array<Hook>;
    readonly afterAll: Array<Hook>;
    readonly beforeEach: Array<Hook>;
    readonly afterEach: Array<Hook>;
    readonly skip: boolean;
}

export interface Outcome {
    readonly name: string;
    readonly state: "passed" | "failed" | "skipped";
    readonly error?: string;
}

const suiteOf = (name: string, skip: boolean): Suite => ({
    name,
    tests: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
    skip,
});

const root = suiteOf("", false);
let current = root;

/** A title of `each`: `%s`, `%d`, `%i`, `%p`, `%j` and `%o` in turn, then `$key` of an object. */
const titleOf = (title: string, row: unknown): string => {
    const values = Array.isArray(row) ? [...row] : [row];
    let text = title.replace(/%[sdipjo#%]/g, (mark) => {
        if (mark === "%%") return "%";
        const value = values.shift();
        return mark === "%j" || mark === "%o" ? JSON.stringify(value) : String(value);
    });
    if (typeof row === "object" && row !== null && !Array.isArray(row)) {
        text = text.replace(/\$([A-Za-z_]\w*)/g, (whole, key: string) =>
            key in row ? String(Reflect.get(row, key)) : whole,
        );
    }
    return text;
};

const argsOf = (row: unknown): ReadonlyArray<unknown> => (Array.isArray(row) ? row : [row]);

const timeoutOf = (options: unknown): number =>
    typeof options === "number"
        ? options
        : typeof options === "object" && options !== null && "timeout" in options
          ? Number(options.timeout)
          : // Bun's default is 5 s; a page's timers are slower, so the page gives 30 s, as the
            // Node run does.
            30_000;

const addTest = (name: string, body: Body | undefined, options?: unknown): void => {
    current.tests.push({ name, body, timeout: timeoutOf(options) });
};

const addSuite = (name: string, body: Body, skip: boolean): void => {
    const suite = suiteOf(name, skip || current.skip);
    current.tests.push(suite);
    const parent = current;
    current = suite;
    try {
        body();
    } finally {
        current = parent;
    }
};

const eachOf =
    <T>(add: (name: string, body: (...args: Array<unknown>) => unknown, options?: unknown) => T) =>
    (rows: ReadonlyArray<unknown>) =>
    (title: string, body: (...args: Array<unknown>) => unknown, options?: unknown) => {
        for (const row of rows) add(titleOf(title, row), () => body(...argsOf(row)), options);
    };

const testFunction = (name: string, body?: Body, options?: unknown) => addTest(name, body, options);
export const test = Object.assign(testFunction, {
    skip: (name: string) => addTest(name, undefined),
    todo: (name: string) => addTest(name, undefined),
    only: testFunction,
    skipIf: (condition: unknown) => (name: string, body?: Body, options?: unknown) =>
        addTest(name, condition ? undefined : body, options),
    if: (condition: unknown) => (name: string, body?: Body, options?: unknown) =>
        addTest(name, condition ? body : undefined, options),
    each: eachOf((name, body, options) => addTest(name, body, options)),
});

const describeFunction = (name: string, body: Body) => addSuite(name, body, false);
export const describe = Object.assign(describeFunction, {
    skip: (name: string, body: Body) => addSuite(name, body, true),
    only: describeFunction,
    each: eachOf((name, body) => addSuite(name, body, false)),
});

export const beforeAll = (hook: Hook) => current.beforeAll.push(hook);
export const afterAll = (hook: Hook) => current.afterAll.push(hook);
export const beforeEach = (hook: Hook) => current.beforeEach.push(hook);
export const afterEach = (hook: Hook) => current.afterEach.push(hook);

/** vitest's `expect`, made as vitest makes it: chai's, counting its assertions. */
export const expect = Object.assign(
    (value: unknown, message?: string) => {
        const { assertionCalls } = getState(expect);
        setState({ assertionCalls: assertionCalls + 1 }, expect);
        return chai.expect(value, message);
    },
    chai.expect,
    {
        getState: () => getState(expect),
        setState: (state: object) => setState(state, expect),
        extend: (matchers: object) => chai.expect.extend(expect, matchers),
    },
);
setState(
    {
        assertionCalls: 0,
        isExpectingAssertions: false,
        isExpectingAssertionsError: null,
        expectedAssertionsNumber: null,
        expectedAssertionsNumberErrorGen: null,
    },
    expect,
);

export const vi = { spyOn };

const withDeadline = async (body: () => unknown, timeout: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new Error(`timed out in ${timeout}ms`)), timeout);
    });
    try {
        await Promise.race([Promise.resolve().then(body), late]);
    } finally {
        clearTimeout(timer);
    }
};

const textOf = (error: unknown): string =>
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/**
 * Runs every test registered, in order, each `describe`'s hooks around its own, but those whose
 * full title `skip` names: those are skipped, with the reason given.
 */
export const run = async (
    skip: Readonly<Record<string, string>> = {},
): Promise<ReadonlyArray<Outcome>> => {
    const outcomes: Array<Outcome> = [];
    const walk = async (
        suite: Suite,
        path: ReadonlyArray<string>,
        before: ReadonlyArray<Hook>,
        after: ReadonlyArray<Hook>,
    ): Promise<void> => {
        const titles = suite.name === "" ? path : [...path, suite.name];
        const eachBefore = [...before, ...suite.beforeEach];
        const eachAfter = [...suite.afterEach, ...after];
        let failedSetUp: string | undefined;
        if (!suite.skip) {
            try {
                for (const hook of suite.beforeAll) await withDeadline(hook, 30_000);
            } catch (error) {
                failedSetUp = textOf(error);
            }
        }
        for (const item of suite.tests) {
            if ("tests" in item) {
                await walk(item, titles, eachBefore, eachAfter);
                continue;
            }
            const name = [...titles, item.name].join(" > ");
            const left = skip[name];
            if (suite.skip || item.body === undefined || left !== undefined) {
                outcomes.push(
                    left === undefined
                        ? { name, state: "skipped" }
                        : { name, state: "skipped", error: left },
                );
                continue;
            }
            if (failedSetUp !== undefined) {
                outcomes.push({ name, state: "failed", error: `beforeAll: ${failedSetUp}` });
                continue;
            }
            const body = item.body;
            try {
                for (const hook of eachBefore) await withDeadline(hook, 30_000);
                await withDeadline(body, item.timeout);
                outcomes.push({ name, state: "passed" });
            } catch (error) {
                outcomes.push({ name, state: "failed", error: textOf(error) });
            } finally {
                for (const hook of eachAfter) await withDeadline(hook, 30_000).catch(() => {});
            }
        }
        if (!suite.skip) {
            for (const hook of suite.afterAll) await withDeadline(hook, 30_000).catch(() => {});
        }
    };
    await walk(root, [], [], []);
    return outcomes;
};
