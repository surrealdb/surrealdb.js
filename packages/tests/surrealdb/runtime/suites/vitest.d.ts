/**
 * The members of vitest that the adapters use. vitest is fetched by `bunx` at the version
 * `scripts/v3-runtime-node-suites.ts` pins and is not installed in the workspace, so its own
 * declarations are not here. Each member the suites reach through the alias of `bun:test` is
 * typed as `bun:test`'s, which is what the alias claims it is; the run under Node tests it.
 */
declare module "vitest" {
    export const describe: typeof import("bun:test").describe;
    export const test: typeof import("bun:test").test;
    export const expect: typeof import("bun:test").expect;
    export const beforeAll: typeof import("bun:test").beforeAll;
    export const afterAll: typeof import("bun:test").afterAll;
    export const afterEach: typeof import("bun:test").afterEach;

    /** A test or a suite, as far as the setup reads it: its name, its parent, its file. */
    export interface Task {
        readonly name: string;
        readonly suite?: Task;
        readonly file: { readonly name: string };
    }

    export function beforeEach(
        hook: (context: { readonly task: Task; skip(note?: string): void }) => unknown,
    ): void;

    export const vi: { readonly spyOn: typeof import("bun:test").spyOn };
}

/**
 * The parts of vitest's `expect` that the page's runner of `browser-runner.ts` is made of, at the
 * versions `scripts/v3-runtime-chromium-suites.ts` installs into a temporary folder for the page:
 * they are not installed in the workspace either. Only what the runner calls is declared.
 */
declare module "chai" {
    /** chai's `expect`; the runner hands it on as `bun:test`'s, which the run tests. */
    export const expect: typeof import("bun:test").expect & {
        extend(expect: unknown, matchers: object): void;
    };
    export function use(plugin: unknown): void;
}

declare module "@vitest/expect" {
    export const JestExtend: unknown;
    export const JestChaiExpect: unknown;
    export const JestAsymmetricMatchers: unknown;
    export function getState(expect: unknown): { readonly assertionCalls: number };
    export function setState(state: object, expect: unknown): void;
}

declare module "@vitest/spy" {
    export const spyOn: typeof import("bun:test").spyOn;
}
