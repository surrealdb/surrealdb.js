/**
 * Tests of the code-rule check behind `bun run v3:rules`. A gate that cannot fail proves nothing,
 * so each rule is shown to reject a source that breaks it and to accept one that does not.
 *
 * The last test reads `AGENTS.md` and `v3/TRACE.md`, and fails when a code rule of `AGENTS.md`
 * has no row saying what checks it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkRules, type RuleName, rules, rulesFor } from "../../../../../scripts/v3-rules.ts";

const root = resolve(import.meta.dir, "../../../../..");
const core = "packages/sdk/src/Thing.ts";

/** The rules a source breaks, when it sits at `file`. */
const broken = (source: string, file = core): ReadonlyArray<RuleName> => [
    ...new Set(checkRules(file, source).map((violation) => violation.rule)),
];

describe("where the rules apply", () => {
    test("the client, the machine and the tests each get their rules", () => {
        expect(rulesFor(core)).toContain("throw");
        expect(rulesFor("packages/connection/src/machine.ts")).toContain("timer");
        expect(rulesFor("packages/tests/surrealdb/unit/x.test.ts")).toEqual([
            "assertion",
            "provide-service",
            "skip",
        ]);
        expect(rulesFor(core)).toContain("decoder-order");
        expect(rulesFor("packages/tests/surrealdb/typecheck/target/api-negative.ts")).not.toContain(
            "channel",
        );
    });

    test("the facade may make a Promise and run an Effect; nothing else may", () => {
        expect(rulesFor("packages/sdk/src/promise/index.ts")).not.toContain("promise");
        expect(rulesFor("packages/sdk/src/promise/index.ts")).not.toContain("detached");
        expect(rulesFor("packages/sdk/src/testing/index.ts")).toContain("detached");
    });

    test("the WASM worker script, which has no Effect, may wait with a Promise; its layer may not", () => {
        const worker = "packages/wasm/src-ts/worker/worker-agent.ts";
        expect(rulesFor(worker)).not.toContain("promise");
        expect(rulesFor(worker)).toContain("throw");
        expect(rulesFor(worker)).toContain("timer");
        expect(rulesFor("packages/wasm/src-ts/index.ts")).toContain("promise");
    });

    test("internal helpers may hold state; what an entry shows may not", () => {
        expect(rulesFor("packages/sdk/src/internal/state.ts")).not.toContain("writable-state");
        expect(rulesFor(core)).toContain("writable-state");
    });

    test("the scripts are not checked", () => {
        expect(rulesFor("scripts/v3-rules.ts")).toEqual([]);
    });
});

describe("six constructs that break a code rule", () => {
    test("an uncommented assertion to a sealed id", () => {
        expect(broken("export const id = 5 as unknown as CallId;")).toEqual(["assertion"]);
    });
    test("a throw", () => {
        expect(broken(`export const f = () => { throw new Error("no"); };`)).toEqual(["throw"]);
    });
    test("a timer", () => {
        expect(broken("setTimeout(() => {}, 1);")).toEqual(["timer"]);
    });
    test("a switch with a default", () => {
        expect(
            broken(
                `export const f = (k: "a" | "b") => { switch (k) { case "a": return 1; default: return 2; } };`,
            ),
        ).toEqual(["switch-default"]);
    });
    test("an id forged through JSON.parse", () => {
        expect(broken(`export const id: CallId = JSON.parse("1");`)).toEqual(["json-parse"]);
    });
    test("a capability granted with another's value", () => {
        expect(
            broken(
                `export const p = Effect.provideService(Capability.Live, { capability: "sessions" });`,
            ),
        ).toEqual(["provide-service"]);
    });
});

describe("assertion", () => {
    test("a commented assertion, `as const` and `satisfies` are allowed", () => {
        expect(
            broken(`// A type assertion: the counter is the id.\nexport const id = 5 as CallId;`),
        ).toEqual([]);
        expect(
            broken("export const id = 5 as CallId; // type assertion: the counter is the id"),
        ).toEqual([]);
        expect(
            broken(
                `const make = () => {\n    // The one place an id is made, so a type\n    // assertion.\n    const next = () => calls as CallId;\n};`,
            ),
        ).toEqual([]);
        expect(broken(`export const list = ["a"] as const;`)).toEqual([]);
        expect(broken("export const n = { a: 1 } satisfies object;")).toEqual([]);
    });
    test("an angle-bracket assertion and a non-null assertion count too", () => {
        expect(broken("export const id = <CallId>five;")).toEqual(["assertion"]);
        expect(broken("export const first = list[0]!;")).toEqual(["assertion"]);
    });
    test("a comment that says something else does not explain it", () => {
        expect(broken("// The id.\nexport const id = 5 as CallId;")).toEqual(["assertion"]);
    });
    test("a comment on another statement does not explain it", () => {
        expect(
            broken(`// A type assertion.\nconst a = 1;\nexport const id = 5 as CallId;`),
        ).toEqual(["assertion"]);
    });
});

describe("throw, timers and Promises", () => {
    test("a timer through globalThis is a timer; a field of that name is not", () => {
        expect(broken("globalThis.setInterval(f, 1);")).toEqual(["timer"]);
        expect(broken("export const t = clock.setTimeout;")).toEqual([]);
    });
    test("an async function, await, a Promise and `then` are refused outside the facade", () => {
        expect(broken("export const f = async () => 1;")).toEqual(["promise"]);
        expect(broken("export const p = Promise.resolve(1);")).toEqual(["promise"]);
        expect(broken("export const p = new Promise(() => {});")).toEqual(["promise"]);
        expect(broken("export type P = PromiseLike<1>;")).toEqual(["promise"]);
        expect(broken("export const p = thing.then(f);")).toEqual(["promise"]);
        expect(
            broken("export const f = async () => 1;", "packages/sdk/src/promise/index.ts"),
        ).toEqual([]);
    });
    test("the machine is held to the same", () => {
        const file = "packages/connection/src/machine.ts";
        expect(broken(`throw new Error("x");`, file)).toEqual(["throw"]);
        expect(broken("export const f = async () => 1;", file)).toEqual(["promise"]);
    });
});

describe("detached", () => {
    test("running an Effect or forking outside a scope is refused", () => {
        for (const member of ["runFork", "runPromise", "runSync", "forkDetach", "forkChild"]) {
            expect(broken(`export const x = Effect.${member}(program);`)).toEqual(["detached"]);
        }
        expect(broken("export const r = ManagedRuntime.make(layer);")).toEqual(["detached"]);
    });
    test("forking into a scope is allowed", () => {
        expect(broken("export const x = Effect.forkScoped(program);")).toEqual([]);
        expect(broken("export const x = Effect.forkIn(program, scope);")).toEqual([]);
    });
});

describe("switch-default", () => {
    test("a default that states what falls through is allowed, and no default is", () => {
        expect(
            broken(`switch (input.kind) { case "a": break; default: input satisfies never; }`),
        ).toEqual([]);
        expect(broken(`switch (input.kind) { case "a": break; }`)).toEqual([]);
    });
});

describe("provide-service", () => {
    test("only the one-argument form is allowed, here and in the tests", () => {
        expect(broken("export const p = Effect.provideService(Key)(value);")).toEqual([]);
        expect(broken("export const p = Effect.provideService(program, Key, value);")).toEqual([
            "provide-service",
        ]);
        expect(
            broken(
                "const p = program.pipe(Effect.provideService(Key, value));",
                "packages/tests/surrealdb/unit/x.test.ts",
            ),
        ).toEqual(["provide-service"]);
    });
});

describe("channel", () => {
    test("unknown, any, object or Error in E or R is refused; in A it is allowed", () => {
        expect(broken("export type A = Effect.Effect<unknown, SurrealQueryError>;")).toEqual([]);
        for (const loose of ["unknown", "any", "object", "Error"]) {
            expect(broken(`export type A = Effect.Effect<1, ${loose}>;`)).toEqual(["channel"]);
            expect(broken(`export type A = Stream.Stream<1, never, ${loose}>;`)).toEqual([
                "channel",
            ]);
        }
        expect(broken("export type L = Layer<Surreal, Error>;")).toEqual(["channel"]);
    });
});

describe("writable-state", () => {
    test("an exported type that holds a reference or a writable queue is refused", () => {
        expect(
            broken(
                "export interface Client { readonly status: SubscriptionRef.SubscriptionRef<Status> }",
            ),
        ).toEqual(["writable-state"]);
        expect(broken("export const make = (): Ref.Ref<number> => ref;")).toEqual([
            "writable-state",
        ]);
        expect(broken("export type Q = Queue.Queue<Event>;")).toEqual(["writable-state"]);
    });
    test("a read-only view, a dequeue and a private reference are allowed", () => {
        expect(broken("export interface Client { readonly status: Subscribable<Status> }")).toEqual(
            [],
        );
        expect(broken("export type Q = Queue.Dequeue<Event>;")).toEqual([]);
        expect(broken("const ref: Ref.Ref<number> = make();")).toEqual([]);
    });
});

describe("message-text", () => {
    test("a message that is matched, compared or switched on is refused", () => {
        expect(broken(`if (error.message.includes("conflict")) {}`)).toEqual(["message-text"]);
        expect(broken(`if (error.message === "conflict") {}`)).toEqual(["message-text"]);
        expect(broken("switch (error.message) { case 'x': }")).toEqual(["message-text"]);
        expect(broken("if (/conflict/.test(error.message)) {}")).toEqual(["message-text"]);
    });
    test("only isLegacyConsequence in answers.ts may read a message", () => {
        const answers = "packages/sdk/src/answers.ts";
        const at = (name: string) => `const ${name} = (error: E) => /x/.test(error.message);`;
        expect(broken(at("isLegacyConsequence"), answers)).toEqual([]);
        expect(broken(at("isOther"), answers)).toEqual(["message-text"]);
        expect(broken(at("isLegacyConsequence"))).toEqual(["message-text"]);
    });
    test("a message that is only passed on is allowed", () => {
        expect(broken("export const show = (error: E) => ({ text: error.message });")).toEqual([]);
    });
});

describe("brand", () => {
    test("a field or parameter named for a brand or a sealed id is not a plain string or number", () => {
        expect(broken("export interface Use { readonly namespace: string }")).toEqual(["brand"]);
        expect(broken("export const attach = (session: string) => session;")).toEqual(["brand"]);
        expect(
            broken("export interface Call { readonly generation?: number | undefined }"),
        ).toEqual(["brand"]);
        expect(broken("export interface Use { readonly namespace: Namespace }")).toEqual([]);
    });
    test("a sealed id has no constructor", () => {
        expect(broken("export const SessionId = (value: string) => value;")).toEqual(["brand"]);
        expect(broken("export const Namespace = brand<string>();")).toEqual([]);
    });
});

describe("decoder-order", () => {
    const options = `
        interface WithDecoder<D> { readonly decoder: D }
        interface WithoutDecoder { readonly decoder?: never }
    `;
    test("the 2.x shape of create, with content in front of the options, is refused", () => {
        expect(
            broken(`${options}
                export interface Q {
                    readonly create: {
                        <D>(what: Table, content: unknown, options: WithDecoder<D>): A<D>;
                        (what: Table, content: unknown): B;
                    };
                }`),
        ).toEqual(["decoder-order"]);
    });
    test("the form without a decoder first, or options that do not say so, are refused", () => {
        expect(
            broken(`${options}
                export interface Q {
                    query(text: string, options?: QueryOptions): B;
                    query<D>(text: string, options: QueryOptions & WithDecoder<D>): A<D>;
                }`),
        ).toEqual(["decoder-order"]);
        const messages = checkRules(
            core,
            `${options}
            export type Select = {
                <D>(what: Table, options: WithDecoder<D>): A<D>;
                (what: Table, options?: { readonly fetch?: string }): B;
            };`,
        ).map((violation) => violation.message);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toStartWith("the options of the form without a decoder");
    });
    test("an options type of the same file that extends WithoutDecoder says so", () => {
        const shape = (plain: string) => `${options}
            interface QueryFields { readonly bindings?: unknown }
            ${plain}
            export type Query = {
                <D>(text: string, options: QueryFields & WithDecoder<D>): A<D>;
                (text: string, options?: QueryOptions): B;
            };`;
        expect(
            broken(shape("export interface QueryOptions extends QueryFields, WithoutDecoder {}")),
        ).toEqual([]);
        expect(broken(shape("export interface QueryOptions extends QueryFields {}"))).toEqual([
            "decoder-order",
        ]);
    });

    test("the shape the target has is allowed", () => {
        expect(
            broken(`${options}
                export interface Q {
                    readonly create: {
                        <D>(what: Table, options: ContentOptions & WithDecoder<D>): A<D>;
                        (what: Table, options?: ContentOptions & WithoutDecoder): B;
                    };
                    readonly select: {
                        <D>(what: Table, options: WithDecoder<D>): A<D>;
                        (what: Table): B;
                    };
                }`),
        ).toEqual([]);
    });
});

describe("skip", () => {
    const file = "packages/tests/surrealdb/unit/x.test.ts";
    test("a focused test is refused, with or without a comment", () => {
        expect(broken(`test.only("x", () => {});`, file)).toEqual(["skip"]);
        expect(broken(`// Just this one.\ntest.only("x", () => {});`, file)).toEqual(["skip"]);
    });
    test("a skipped test needs a reason beside it", () => {
        expect(broken(`test.skip("x", () => {});`, file)).toEqual(["skip"]);
        expect(
            broken(
                `// Needs a server of 3.0 or later; PARITY row "x".\ntest.skip("x", () => {});`,
                file,
            ),
        ).toEqual([]);
    });
});

describe("the rules in their less common forms", () => {
    const tests = "packages/tests/surrealdb/unit/x.test.ts";

    test("a comment on the function around an assertion does not explain it", () => {
        expect(
            broken(
                "// A type assertion is never needed here.\nexport function f() {\n    const a = 1;\n    return a as CallId;\n}",
            ),
        ).toEqual(["assertion"]);
    });

    test("a reference made and kept inside a function or a private member is not shown", () => {
        expect(
            broken(
                "export const make = () => {\n    const ref: Ref.Ref<number> = made;\n    return 1;\n};",
            ),
        ).toEqual([]);
        expect(broken("export class C {\n    readonly #ref: Ref.Ref<number> = made;\n}")).toEqual(
            [],
        );
    });

    test("a type exported by name, not by a modifier, is shown", () => {
        expect(
            broken(
                "interface State { readonly s: SubscriptionRef.SubscriptionRef<number> }\nexport type { State };",
            ),
        ).toEqual(["writable-state"]);
    });

    test("a loose member of a union in E or R is refused", () => {
        expect(broken("export type A = Effect.Effect<1, Error | SurrealUsageError>;")).toEqual([
            "channel",
        ]);
        expect(broken("export type A = Effect.Effect<1, never, (unknown)>;")).toEqual(["channel"]);
    });

    test("a Promise or JSON.parse reached through globalThis counts", () => {
        expect(broken("export const p = globalThis.Promise.resolve(1);")).toEqual(["promise"]);
        expect(broken('export const v = globalThis.JSON.parse("1");')).toEqual(["json-parse"]);
    });

    test("a way to run an Effect imported by name and called counts", () => {
        expect(broken('import { runFork } from "effect/Effect";\nrunFork(program);')).toEqual([
            "detached",
        ]);
        expect(broken('import { forkDetach as go } from "effect/Effect";\ngo(program);')).toEqual([
            "detached",
        ]);
        expect(broken("const { runPromise } = Effect;\nrunPromise(program);")).toEqual([
            "detached",
        ]);
    });

    test("a default that states what falls through inside a block is allowed", () => {
        expect(
            broken('switch (k) { case "a": break; default: { k satisfies never; break; } }'),
        ).toEqual([]);
    });

    test("an exported function or class named for a sealed id is a constructor", () => {
        expect(broken("export function SessionId(value: string) { return value; }")).toEqual([
            "brand",
        ]);
    });

    test("a focused or skipped test through a chain counts", () => {
        expect(broken('test.only.each([1])("x", () => {});', tests)).toEqual(["skip"]);
        expect(broken('describe.skip.each([1])("x", () => {});', tests)).toEqual(["skip"]);
    });
});

describe("the rules where a check could be met in name only", () => {
    test("a marker nested inside a field does not say the options hold no decoder", () => {
        expect(
            broken(`
                interface WithDecoder<D> { readonly decoder: D }
                interface WithoutDecoder { readonly decoder?: never }
                export type Query = {
                    <D>(text: string, options: { bindings?: unknown } & WithDecoder<D>): A<D>;
                    (text: string, options?: { readonly nested?: WithoutDecoder }): B;
                };`),
        ).toEqual(["decoder-order"]);
    });

    test("writable state in an exported namespace or a class's type parameter is shown", () => {
        expect(
            broken("export namespace N { export const state: Ref.Ref<number> = made; }"),
        ).toEqual(["writable-state"]);
        expect(broken("export class C<T = Ref.Ref<number>> {}")).toEqual(["writable-state"]);
    });

    test("a comment above an outer statement does not explain an assertion in an inner one", () => {
        expect(
            broken(
                "export const f = (a: boolean, b: boolean, x: unknown) => {\n    // A type assertion here.\n    if (a)\n        if (b)\n            return x as string;\n};",
            ),
        ).toEqual(["assertion"]);
    });

    test("a default must name the switch's own value, with a type that is not unknown", () => {
        expect(
            broken('switch (k) { case "a": break; default: { true satisfies unknown; break; } }'),
        ).toEqual(["switch-default"]);
        expect(broken('switch (k) { case "a": break; default: other satisfies never; }')).toEqual([
            "switch-default",
        ]);
        expect(
            broken('switch (input.kind) { case "a": break; default: input satisfies never; }'),
        ).toEqual([]);
    });

    test("writable state in a method held as a field, an index signature or a protected member is shown", () => {
        expect(broken("export class K { state = (): Ref.Ref<number> => made; }")).toEqual([
            "writable-state",
        ]);
        expect(broken("export class K { [key: string]: Ref.Ref<number>; }")).toEqual([
            "writable-state",
        ]);
        expect(broken("export class K { protected readonly r: Ref.Ref<number> = made; }")).toEqual([
            "writable-state",
        ]);
        expect(
            broken("export namespace N { export interface S { readonly r: Ref.Ref<number> } }"),
        ).toEqual(["writable-state"]);
    });

    test("a sealed id exported as a namespace or through a list is refused", () => {
        expect(broken("export namespace CallId {}")).toEqual(["brand"]);
        expect(broken("const CallId = (n: number) => n;\nexport { CallId };")).toEqual(["brand"]);
    });

    test("an Effect written through import() is held to the channel rule", () => {
        expect(broken('export type A = import("effect/Effect").Effect<void, Error>;')).toEqual([
            "channel",
        ]);
    });

    test("a comment after the code on the line before explains that code, not the next line", () => {
        expect(
            broken(
                "const a = 1 as CallId; // type assertion: the counter is the id\nconst b = 2 as SessionId;\n",
            ),
        ).toEqual(["assertion"]);
    });

    test("a run function read with a literal key counts", () => {
        expect(broken('export const x = Effect["runFork"](program);')).toEqual(["detached"]);
    });

    test("writable state through a merged name, an overload, export default or a returned function is shown", () => {
        expect(
            broken(
                "interface State { readonly s: SubscriptionRef.SubscriptionRef<number> }\nconst State = {};\nexport { State };",
            ),
        ).toEqual(["writable-state"]);
        expect(
            broken(
                "function f(x: Ref.Ref<number>): void;\nfunction f(x: unknown): void {}\nexport { f };",
            ),
        ).toEqual(["writable-state"]);
        expect(broken("const s: Ref.Ref<number> = made;\nexport default s;")).toEqual([
            "writable-state",
        ]);
        expect(broken("export const make = () => (): Ref.Ref<number> => made;")).toEqual([
            "writable-state",
        ]);
        expect(broken("export const r: TxRef.TxRef<number> = made;")).toEqual(["writable-state"]);
    });

    test("a focused test after a call in the chain counts", () => {
        expect(
            broken(
                '// The reason.\ntest.if(true).only("x", () => {});',
                "packages/tests/surrealdb/unit/x.test.ts",
            ),
        ).toEqual(["skip"]);
    });

    test("a union of options is marked only when every member is", () => {
        expect(
            broken(`
                interface WithDecoder<D> { readonly decoder: D }
                interface WithoutDecoder { readonly decoder?: never }
                export type Query = {
                    <D>(text: string, options: WithDecoder<D>): A<D>;
                    (text: string, options?: WithoutDecoder | { readonly bindings?: unknown }): B;
                };`),
        ).toEqual(["decoder-order"]);
    });

    test("parentheses do not change what a default states", () => {
        expect(broken('switch (k) { case "a": break; default: k satisfies (unknown); }')).toEqual([
            "switch-default",
        ]);
        expect(broken('switch ((k)) { case "a": break; default: k satisfies "b"; }')).toEqual([]);
    });

    test("a block comment with code after it on the line explains that code only", () => {
        expect(
            broken("/* type assertion: the first */ const a = x as A;\nconst b = y as B;\n"),
        ).toEqual(["assertion"]);
    });

    test("writable state in an ambient namespace, a default export or an import type is shown", () => {
        expect(broken("export declare namespace N { const state: Ref.Ref<number>; }")).toEqual([
            "writable-state",
        ]);
        expect(broken("export default (): Ref.Ref<number> => state;")).toEqual(["writable-state"]);
        expect(
            broken('export interface S { readonly r: import("effect/Ref").Ref<number> }'),
        ).toEqual(["writable-state"]);
    });

    test("a sealed id's name passed on from another module is refused, but not as a type only", () => {
        expect(broken('export { makeId as SessionId } from "./ids.ts";')).toEqual(["brand"]);
        expect(broken("class Local {}\nexport type { Local as SessionId };")).toEqual([]);
    });

    test("the last forms: a dotted namespace, a namespace's export list, an enum, a loose default type", () => {
        expect(broken("export namespace A.B { export const r: Ref.Ref<number> = made; }")).toEqual([
            "writable-state",
        ]);
        expect(
            broken("export namespace N { const r: Ref.Ref<number> = made; export { r }; }"),
        ).toEqual(["writable-state"]);
        expect(broken("export enum CallId { A = 1 }")).toEqual(["brand"]);
        expect(
            broken(
                "namespace CallId { export const make = (n: number) => n; }\nexport { CallId };",
            ),
        ).toEqual(["brand"]);
        expect(
            broken('switch (k) { case "a": break; default: k satisfies unknown | never; }'),
        ).toEqual(["switch-default"]);
        expect(broken('switch (k) { case "a": break; default: k satisfies {}; }')).toEqual([
            "switch-default",
        ]);
    });

    test("a constructor of a sealed id exported by a list is refused", () => {
        expect(
            broken("function SessionId(value: string) { return value; }\nexport { SessionId };"),
        ).toEqual(["brand"]);
    });
});

describe("every code rule of AGENTS.md has a check", () => {
    const section = (text: string, heading: string): string => {
        const start = text.indexOf(`## ${heading}`);
        if (start < 0) return "";
        const end = text.indexOf("\n## ", start + 1);
        return text.slice(start, end < 0 ? undefined : end);
    };
    const agents = readFileSync(resolve(root, "AGENTS.md"), "utf8");
    const trace = readFileSync(resolve(root, "v3/TRACE.md"), "utf8");
    const named = [...section(agents, "Code rules").matchAll(/^- \*\*(.+?)\*\*/gm)].map(
        (match) => match[1] ?? "",
    );
    const table = section(trace, "The code rules");

    test("AGENTS.md has code rules to read", () => {
        expect(named.length).toBeGreaterThan(10);
    });

    test("v3/TRACE.md has a row for each", () => {
        const rows = [...table.matchAll(/^\| (.+?) \|/gm)].map((match) => match[1] ?? "");
        const missing = named.filter((rule) => !rows.includes(rule));
        expect(missing).toEqual([]);
    });

    test("each rule the table says this script checks exists, and each rule here is in the table", () => {
        const cited = [...table.matchAll(/`v3:rules`((?:,? `[a-z-]+`)+)/g)].flatMap((match) =>
            [...(match[1] ?? "").matchAll(/`([a-z-]+)`/g)].map((name) => name[1] ?? ""),
        );
        expect([...new Set(cited)].sort()).toEqual(Object.keys(rules).sort());
    });
});

describe("queryable-assertion (N04)", () => {
    const checked = `
        const checked = {
            query: query satisfies Exactly<typeof query, Out, E, R>,
            select: select,
        };
    `;
    test("a body checked by Exactly may be given its operation's type", () => {
        expect(
            broken(`${checked}
                // type assertion: the checked body's public type
                const calls = { query: checked.query as Queryable<R>["query"] };`),
        ).toEqual([]);
    });
    test("a body Exactly does not check, another name, or a whole Queryable is refused", () => {
        expect(
            broken(`${checked}
                // type assertion: as above
                const a = { select: checked.select as Queryable<R>["select"] };`),
        ).toEqual(["queryable-assertion"]);
        expect(
            broken(`${checked}
                // type assertion: as above
                const b = { select: checked.query as Queryable<R>["select"] };`),
        ).toEqual(["queryable-assertion"]);
        expect(
            broken(`${checked}
                // type assertion: as above
                const c = calls as Queryable<R>;`),
        ).toEqual(["queryable-assertion"]);
    });
});

describe("bound-fields (N11)", () => {
    test("what render gave may be read, by a binding or a callback's parameter", () => {
        expect(
            broken(`
                const a = Effect.gen(function* () {
                    const text = yield* render(query);
                    return [text.query, text.bindings];
                });
                const b = Effect.flatMap(render(query), (done) => [done.query, done.bindings]);`),
        ).toEqual([]);
    });
    test("a query's own text or bindings, read without render, are refused", () => {
        expect(broken("const sent = [query.query, query.bindings];")).toEqual(["bound-fields"]);
        expect(broken("const texts = queries.map((q) => q.query);")).toEqual(["bound-fields"]);
    });
    test("the keyword scan of Transaction.ts reads the text, and only there", () => {
        const scan = `const texts = queries.map((query) => (typeof query === "string" ? query : query.query));`;
        expect(broken(scan, "packages/sdk/src/Transaction.ts")).toEqual([]);
        expect(broken(scan)).toEqual(["bound-fields"]);
    });
});
