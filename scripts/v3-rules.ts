/**
 * `bun run v3:rules`: the code rules of `AGENTS.md` that a reading of the source can check.
 *
 * Each rule has a name, the directories it applies to and a test in
 * `packages/tests/surrealdb/unit/driver/rules.test.ts` that shows it rejecting a source that breaks it
 * and accepting one that does not. `v3/TRACE.md` maps every code rule of `AGENTS.md` to its check:
 * this script, `bun run v3:imports`, a lint rule, a type test or review.
 *
 * Sources are read with the TypeScript parser, so a comment, a string or a template is never
 * mistaken for code. Nothing is type-checked: a construct is matched by how it is written. So a
 * rule here stops the plain way of breaking a rule, and the types and the reviewer stand behind
 * it for the rest. What each rule cannot see is said beside it.
 *
 * The functions are exported so that the tests can run them on small sources.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

export interface Violation {
    readonly file: string;
    readonly line: number;
    readonly rule: RuleName;
    readonly message: string;
}

// ---------------------------------------------------------------------------------------------
// Where each rule applies
// ---------------------------------------------------------------------------------------------

/** The 3.0 client: the core and its entries, and the engines' transport layers. */
const client = ["packages/sdk/src/", "packages/node/src-ts/", "packages/wasm/src-ts/"] as const;
/** The connection machine. It is built into the client. */
const machine = ["packages/connection/src/"] as const;
/** The 3.0 tests. */
const tests = ["packages/tests/surrealdb/"] as const;
/** The Promise facade: the one place where a Promise is made and an Effect is run. */
const facade = "packages/sdk/src/promise/";
/** Helpers that no entry exports. */
const internal = "packages/sdk/src/internal/";
/**
 * The WASM engine's worker script. It runs in a worker of its own, imports nothing from Effect
 * (`v3:imports` checks that), and so can wait on the engine only with a Promise. The layer that
 * talks to it is in the client's zone and is held to every rule.
 */
const workerScript = "packages/wasm/src-ts/worker/";

export const rules = {
    assertion: {
        zones: [...client, ...machine, ...tests],
        says: "a type assertion needs a comment that says why: write `type assertion` and the reason on its statement or its line",
    },
    throw: {
        zones: [...client, ...machine],
        says: "the client does not throw: fail with a tagged error from v3/SHAPE.md",
    },
    timer: {
        zones: [...client, ...machine],
        says: "no timer in the client: use Effect's Clock, Schedule or a sleep in a scope",
    },
    promise: {
        zones: [...client, ...machine],
        except: [facade, workerScript],
        says: "no Promise in the client outside the facade: every operation returns an Effect or a Stream",
    },
    detached: {
        zones: client,
        except: [facade],
        says: "no detached work: fork into a scope with Effect.forkScoped, Effect.forkIn, a FiberHandle or a FiberSet, and run nothing outside the facade",
    },
    "switch-default": {
        zones: [...client, ...machine],
        says: "a switch's default begins with `value satisfies` the members that fall through, or there is no default",
    },
    "json-parse": {
        zones: [...client, ...machine],
        says: "JSON.parse gives `any`, which can become a sealed id or a brand unchecked: decode with a schema",
    },
    "provide-service": {
        zones: [...client, ...machine, ...tests],
        says: "provide a service with Layer.succeed, Context.make or the one-argument Effect.provideService(key)(value): the other forms accept a value wider than the service",
    },
    channel: {
        zones: [...client],
        says: "the error and the requirement of an Effect, a Stream or a Layer are never `unknown`, `any`, `object` or `Error`",
    },
    "writable-state": {
        zones: [...client],
        except: [internal],
        says: "show the caller nothing it could write: an exported type does not hold a reference, a Deferred or a writable queue",
    },
    "message-text": {
        zones: client,
        says: "do not read meaning out of a message: decide by the tag or the server's kind",
    },
    brand: {
        zones: [...client, ...machine],
        says: "an id, a name or a token named in decision 29 is branded or sealed, never a plain string or number, and a sealed id has no constructor",
    },
    "decoder-order": {
        zones: [...client],
        says: "where a call has two forms, the form with the decoder comes first, the other's options say `WithoutDecoder`, and nothing that accepts any object stands in front of the options",
    },
    "queryable-assertion": {
        zones: client,
        says: 'an `as Queryable<...>` is allowed only as `checked.<name> as Queryable<R>["<name>"]`, where `checked.<name>` is a body that `satisfies Exactly<...>` (F05, N04)',
    },
    "bound-fields": {
        zones: client,
        except: ["packages/sdk/src/BoundQuery.ts"],
        says: "read the text and bindings of a query only from what `render` gave: nothing else reads `.query` or `.bindings`, but the keyword scan in Transaction.ts, which reads `.query` (N11)",
    },
    skip: {
        zones: tests,
        says: "no focused test, and a skipped test has a comment with its reason on its line or the line before",
    },
} as const satisfies Readonly<
    Record<
        string,
        {
            readonly zones: ReadonlyArray<string>;
            readonly except?: ReadonlyArray<string>;
            readonly says: string;
        }
    >
>;

export type RuleName = keyof typeof rules;

const ruleNames = Object.keys(rules) as ReadonlyArray<RuleName>; // type assertion: `Object.keys` loses the key type of a literal it is given

/** The rules that apply to a file, by its path from the root of the repository. */
/**
 * The one place the client may read a message (decision 25): `isLegacyConsequence` in
 * `answers.ts`, for a server error that carries no kind and no details.
 */
const legacyPlace = (file: string, node: ts.Node): boolean => {
    if (file !== "packages/sdk/src/answers.ts") return false;
    for (let parent = node.parent; parent !== undefined; parent = parent.parent)
        if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
            return parent.name.text === "isLegacyConsequence";
    return false;
};

export const rulesFor = (file: string): ReadonlyArray<RuleName> =>
    ruleNames.filter((name) => {
        const rule: {
            readonly zones: ReadonlyArray<string>;
            readonly except?: ReadonlyArray<string>;
        } = rules[name];
        return (
            rule.zones.some((zone) => file.startsWith(zone)) &&
            !(rule.except ?? []).some((zone) => file.startsWith(zone))
        );
    });

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

const parse = (source: string, file: string): ts.SourceFile =>
    ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

const lineOf = (file: ts.SourceFile, node: ts.Node): number =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

/** The comments written before a node, and after it on the same line. */
const commentsAround = (file: ts.SourceFile, node: ts.Node): ReadonlyArray<string> => {
    const text = file.getFullText();
    const ranges = [
        ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
        ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? []),
    ];
    return ranges.map((range) => text.slice(range.pos, range.end));
};

/** The comments on the lines of a node and the line before it. */
const commentsNear = (file: ts.SourceFile, node: ts.Node): ReadonlyArray<string> => {
    const first = lineOf(file, node) - 1;
    const last = file.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    const found: Array<string> = [];
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard);
    scanner.setText(file.getFullText());
    for (
        let token = scanner.scan();
        token !== ts.SyntaxKind.EndOfFileToken;
        token = scanner.scan()
    ) {
        if (
            token !== ts.SyntaxKind.SingleLineCommentTrivia &&
            token !== ts.SyntaxKind.MultiLineCommentTrivia
        ) {
            continue;
        }
        const at = file.getLineAndCharacterOfPosition(scanner.getTokenStart());
        const line = at.line + 1;
        // On the line before, only a comment that is the whole line counts: one that follows
        // code there explains that code.
        const before = line === first && first < lineOf(file, node);
        const text = file.getFullText();
        const lineEnd = text.indexOf("\n", scanner.getTokenEnd());
        const alone =
            text
                .slice(file.getPositionOfLineAndCharacter(at.line, 0), scanner.getTokenStart())
                .trim() === "" &&
            text.slice(scanner.getTokenEnd(), lineEnd < 0 ? text.length : lineEnd).trim() === "";
        if (line >= first && line <= last && (!before || alone)) found.push(scanner.getTokenText());
    }
    return found;
};

/** True when comments, read as one text, say `type assertion`, even across a line break. */
const saysAssertion = (comments: ReadonlyArray<string>): boolean =>
    /type\s+assertion/i.test(
        comments.map((comment) => comment.replace(/^\s*(\/\/+|\/\*+|\*+\/?)/gm, " ")).join(" "),
    );

/** The rightmost name of a type's name or an expression's name: `Ref` for `Ref.Ref`. */
const rightmost = (name: ts.EntityName | ts.Expression): string | undefined => {
    if (ts.isIdentifier(name)) return name.text;
    if (ts.isQualifiedName(name)) return name.right.text;
    if (ts.isPropertyAccessExpression(name)) return name.name.text;
    return undefined;
};

/** The text of a name of a type: `Effect.Effect` or `Effect`. */
const nameText = (name: ts.EntityName): string =>
    ts.isIdentifier(name) ? name.text : `${nameText(name.left)}.${name.right.text}`;

const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

const timers = new Set([
    "setTimeout",
    "setInterval",
    "setImmediate",
    "clearTimeout",
    "clearInterval",
    "clearImmediate",
    "queueMicrotask",
    "requestAnimationFrame",
    "requestIdleCallback",
]);

/** The ways to run an Effect or to fork a fiber outside a scope, in `effect` 4.1.7. */
const detachedMembers = new Set([
    "forkChild",
    "forkDetach",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseWith",
    "runPromiseExit",
    "runPromiseExitWith",
    "runSync",
    "runSyncWith",
    "runSyncExit",
    "runSyncExitWith",
    "runCallback",
    "runCallbackWith",
]);

/** Types whose holder can change the SDK's state. A `Queue.Dequeue` only reads, and is allowed. */
const writableTypes = new Set([
    "SubscriptionRef",
    "Ref",
    "SynchronizedRef",
    "MutableRef",
    "Deferred",
    "Queue",
    "Enqueue",
    "PubSub",
    "MutableHashMap",
    "MutableHashSet",
    "MutableList",
    "Latch",
    "TxRef",
    "TxSubscriptionRef",
    "TxQueue",
    "TxEnqueue",
    "TxHashMap",
    "TxHashSet",
    "TxPriorityQueue",
    "TxDeferred",
    "TxPubSub",
    "ScopedRef",
    "RcRef",
    "RcMap",
]);

/** The types an Effect, a Stream or a Layer is written with. */
const channelTypes = new Set([
    "Effect",
    "Effect.Effect",
    "Stream",
    "Stream.Stream",
    "Layer",
    "Layer.Layer",
]);

/** The names decision 29 gives a type of its own, as a field or a parameter is usually called. */
const brandedNames = new Set([
    "namespace",
    "database",
    "access",
    "accessToken",
    "refreshToken",
    "token",
    "liveQueryId",
    "liveId",
    "queryId",
    "callId",
    "generation",
    "session",
    "sessionId",
    "txn",
    "transaction",
    "transactionId",
]);
/** The sealed ids. None has a constructor. */
const sealedIds = new Set(["CallId", "Generation", "SessionId", "TransactionId"]);

const textMethods = new Set([
    "includes",
    "startsWith",
    "endsWith",
    "match",
    "matchAll",
    "search",
    "indexOf",
    "lastIndexOf",
    "split",
    "replace",
    "replaceAll",
    "localeCompare",
]);

const equality = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken,
]);

/** A type that accepts any object, which in front of the options would swallow them. */
const acceptsAnyObject = (type: ts.TypeNode | undefined): boolean => {
    if (type === undefined) return true;
    if (
        type.kind === ts.SyntaxKind.UnknownKeyword ||
        type.kind === ts.SyntaxKind.AnyKeyword ||
        type.kind === ts.SyntaxKind.ObjectKeyword
    ) {
        return true;
    }
    if (ts.isTypeReferenceNode(type)) {
        const name = rightmost(type.typeName);
        return name === "Record" || name === "Bindings";
    }
    return false;
};

/**
 * True when a type is `name`, or holds it at its top: as a member of an intersection or a union,
 * in parentheses, or through an interface of the same file that extends it or a type alias of
 * the same file that is it. A `name` nested inside a field, or given as a type argument, says
 * nothing about the type itself, and does not count. So `interface QueryOptions extends
 * WithoutDecoder` says it holds no decoder wherever it is used.
 */
const mentions = (
    node: ts.Node | undefined,
    name: string,
    local: ReadonlyMap<string, ts.Node> = new Map(),
    seen: Set<string> = new Set(),
): boolean => {
    if (node === undefined) return false;
    if (ts.isParenthesizedTypeNode(node)) return mentions(node.type, name, local, seen);
    // One member of an intersection is enough; every member of a union must say it.
    if (ts.isIntersectionTypeNode(node)) {
        return node.types.some((type) => mentions(type, name, local, new Set(seen)));
    }
    if (ts.isUnionTypeNode(node)) {
        return node.types.every((type) => mentions(type, name, local, new Set(seen)));
    }
    if (ts.isHeritageClause(node)) {
        return node.types.some((type) => mentions(type, name, local, seen));
    }
    const referenced =
        ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)
            ? rightmost(ts.isTypeReferenceNode(node) ? node.typeName : node.expression)
            : undefined;
    if (referenced === undefined) return false;
    if (referenced === name) return true;
    if (seen.has(referenced)) return false;
    seen.add(referenced);
    const declaration = local.get(referenced);
    if (declaration === undefined) return false;
    if (ts.isInterfaceDeclaration(declaration)) {
        return (declaration.heritageClauses ?? []).some((clause) =>
            mentions(clause, name, local, seen),
        );
    }
    return mentions(declaration, name, local, seen);
};

/** The interfaces and type aliases a file declares, by name. */
const localTypes = (file: ts.SourceFile): ReadonlyMap<string, ts.Node> => {
    const found = new Map<string, ts.Node>();
    for (const statement of file.statements) {
        if (ts.isInterfaceDeclaration(statement)) {
            found.set(statement.name.text, statement);
        } else if (ts.isTypeAliasDeclaration(statement)) {
            found.set(statement.name.text, statement.type);
        }
    }
    return found;
};

/** Checks one set of overloads, in the order they are declared. */
const checkOverloads = (
    signatures: ReadonlyArray<ts.SignatureDeclarationBase>,
    report: (node: ts.Node, detail: string) => void,
    local: ReadonlyMap<string, ts.Node>,
): void => {
    /** The index of the parameter that takes a decoder, or -1. */
    const decoderParameter = (signature: ts.SignatureDeclarationBase): number =>
        signature.parameters.findIndex((parameter) =>
            mentions(parameter.type, "WithDecoder", local),
        );
    if (signatures.length < 2) return;
    const withDecoder = signatures.map((signature) => decoderParameter(signature));
    if (withDecoder.every((index) => index < 0)) return;
    let seenPlain = false;
    signatures.forEach((signature, at) => {
        const decoderAt = withDecoder[at] ?? -1;
        if (decoderAt < 0) {
            seenPlain = true;
            for (const [other, index] of withDecoder.entries()) {
                if (index < 0 || other === at) continue;
                const parameter = signature.parameters[index];
                if (parameter !== undefined && !mentions(parameter.type, "WithoutDecoder", local)) {
                    report(
                        parameter,
                        "the options of the form without a decoder do not say `WithoutDecoder`",
                    );
                }
            }
            return;
        }
        if (seenPlain) report(signature, "the form with the decoder comes after one without");
        for (const parameter of signature.parameters.slice(0, decoderAt)) {
            if (acceptsAnyObject(parameter.type)) {
                report(
                    parameter,
                    "a parameter that accepts any object stands in front of the options",
                );
            }
        }
    });
};

/** Checks one source file against the rules that apply to it. */
export const checkRules = (
    file: string,
    source: string,
    only: ReadonlyArray<RuleName> = rulesFor(file),
): Array<Violation> => {
    const applies = new Set(only);
    if (applies.size === 0) return [];
    const tree = parse(source, file);
    const local = localTypes(tree);
    const violations: Array<Violation> = [];
    const report = (rule: RuleName, node: ts.Node, detail?: string) => {
        if (!applies.has(rule)) return;
        violations.push({
            file,
            line: lineOf(tree, node),
            rule,
            message: detail === undefined ? rules[rule].says : `${detail}: ${rules[rule].says}`,
        });
    };

    /**
     * A type assertion is allowed where a comment says so: on the assertion's own line or the
     * line before, or before or after the one statement that holds it. A comment on a function
     * or a block around that statement does not count, so one comment cannot cover many.
     */
    const explained = (node: ts.Node): boolean => {
        // The first statement or class member around the assertion, and no further.
        let at: ts.Node = node;
        while (
            !ts.isSourceFile(at.parent) &&
            !(at.kind >= ts.SyntaxKind.FirstStatement && at.kind <= ts.SyntaxKind.LastStatement) &&
            !ts.isClassElement(at) &&
            !ts.isFunctionDeclaration(at) &&
            !ts.isClassDeclaration(at)
        ) {
            at = at.parent;
        }
        return saysAssertion(commentsAround(tree, at)) || saysAssertion(commentsNear(tree, node));
    };

    /** True when an expression is `name` or `globalThis.name`, and the like. */
    const isGlobal = (expression: ts.Expression, name: string): boolean =>
        (ts.isIdentifier(expression) && expression.text === name) ||
        (ts.isPropertyAccessExpression(expression) &&
            expression.name.text === name &&
            ts.isIdentifier(expression.expression) &&
            ["globalThis", "window", "self", "global"].includes(expression.expression.text));

    /** The bodies of `const checked = { name: body satisfies Exactly<...>, ... }` in the file. */
    const exactlyChecked = new Set<string>();
    const collectChecked = (node: ts.Node): void => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === "checked" &&
            node.initializer !== undefined &&
            ts.isObjectLiteralExpression(node.initializer)
        ) {
            for (const property of node.initializer.properties) {
                if (
                    ts.isPropertyAssignment(property) &&
                    ts.isIdentifier(property.name) &&
                    ts.isSatisfiesExpression(property.initializer) &&
                    ts.isTypeReferenceNode(property.initializer.type) &&
                    rightmost(property.initializer.type.typeName) === "Exactly"
                ) {
                    exactlyChecked.add(property.name.text);
                }
            }
        }
        ts.forEachChild(node, collectChecked);
    };
    collectChecked(tree);

    /** The names bound to what `render` gave: `const x = yield* render(...)`, `(x) =>` of `flatMap(render(...), ...)`. */
    const isRenderCall = (expression: ts.Expression): boolean => {
        const inner = ts.isYieldExpression(expression) ? expression.expression : expression;
        return (
            inner !== undefined &&
            ts.isCallExpression(inner) &&
            ts.isIdentifier(inner.expression) &&
            inner.expression.text === "render"
        );
    };
    const rendered = new Set<ts.Node>();
    const collectRendered = (node: ts.Node): void => {
        if (
            ts.isVariableDeclaration(node) &&
            node.initializer !== undefined &&
            isRenderCall(node.initializer)
        ) {
            rendered.add(node.name);
        }
        if (ts.isCallExpression(node) && node.arguments.length >= 2) {
            const [first, second] = node.arguments;
            if (
                first !== undefined &&
                isRenderCall(first) &&
                second !== undefined &&
                (ts.isArrowFunction(second) || ts.isFunctionExpression(second))
            ) {
                const parameter = second.parameters[0];
                if (parameter !== undefined) rendered.add(parameter.name);
            }
        }
        ts.forEachChild(node, collectRendered);
    };
    collectRendered(tree);
    const renderedNames = new Set(
        [...rendered].flatMap((name) => (ts.isIdentifier(name) ? [name.text] : [])),
    );
    const fromRender = (node: ts.PropertyAccessExpression): boolean => {
        const object = node.expression;
        if (ts.isIdentifier(object) && renderedNames.has(object.text)) return true;
        // A checked body of `Query.ts`, read by its operation's name, is no query's text, and
        // an operation's `options.bindings` are the caller's, which `render` is given.
        if (ts.isIdentifier(object) && (object.text === "checked" || object.text === "options")) {
            return true;
        }
        // The keyword scan of a batch, which reads the text before it renders it.
        return (
            tree.fileName.endsWith("packages/sdk/src/Transaction.ts") &&
            node.name.text === "query" &&
            ts.isConditionalExpression(node.parent) &&
            node.parent.whenFalse === node
        );
    };

    /** True for `Queryable<...>` and for `Queryable<...>[...]`. */
    const queryableAssertion = (type: ts.TypeNode): boolean => {
        const base = ts.isIndexedAccessTypeNode(type) ? type.objectType : type;
        return ts.isTypeReferenceNode(base) && rightmost(base.typeName) === "Queryable";
    };

    /** True for `checked.name as Queryable<R>["name"]` with `checked.name` checked by `Exactly`. */
    const coveredByExactly = (node: ts.AsExpression): boolean => {
        const { expression, type } = node;
        if (!ts.isPropertyAccessExpression(expression)) return false;
        if (!ts.isIdentifier(expression.expression) || expression.expression.text !== "checked") {
            return false;
        }
        const name = expression.name.text;
        return (
            ts.isIndexedAccessTypeNode(type) &&
            ts.isLiteralTypeNode(type.indexType) &&
            ts.isStringLiteral(type.indexType.literal) &&
            type.indexType.literal.text === name &&
            exactlyChecked.has(name)
        );
    };

    const visit = (node: ts.Node): void => {
        // A type assertion, an angle-bracket assertion and a non-null assertion.
        if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
            const isConst =
                ts.isTypeReferenceNode(node.type) &&
                ts.isIdentifier(node.type.typeName) &&
                node.type.typeName.text === "const";
            if (!isConst && !explained(node)) report("assertion", node);
        }
        if (ts.isNonNullExpression(node) && !explained(node)) report("assertion", node);

        // The text and bindings of a query are read only from what `render` gave (N11).
        if (
            ts.isPropertyAccessExpression(node) &&
            (node.name.text === "query" || node.name.text === "bindings") &&
            !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
            !fromRender(node)
        ) {
            report("bound-fields", node, `\`.${node.name.text}\``);
        }

        // An assertion to a `Queryable` gives one checked body the public type of its operation,
        // and is allowed only where F05's equality check covers that body (N04).
        if (ts.isAsExpression(node) && queryableAssertion(node.type) && !coveredByExactly(node)) {
            report("queryable-assertion", node);
        }

        if (ts.isThrowStatement(node)) report("throw", node);

        if (ts.isIdentifier(node) && timers.has(node.text)) {
            const parent = node.parent;
            const isOwnName =
                (ts.isPropertyAccessExpression(parent) && parent.name === node
                    ? !ts.isIdentifier(parent.expression) ||
                      !["globalThis", "window", "self", "global"].includes(parent.expression.text)
                    : false) ||
                (ts.isPropertySignature(parent) && parent.name === node) ||
                (ts.isPropertyAssignment(parent) && parent.name === node);
            if (!isOwnName) report("timer", node);
        }

        // A Promise is made, awaited, chained or named.
        if (
            ts.canHaveModifiers(node) &&
            (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
        ) {
            report("promise", node, "an async function");
        }
        if (ts.isAwaitExpression(node)) report("promise", node, "await");
        if (ts.isIdentifier(node) && (node.text === "Promise" || node.text === "PromiseLike")) {
            const parent = node.parent;
            const isOtherName =
                (ts.isPropertyAccessExpression(parent) &&
                    parent.name === node &&
                    !isGlobal(parent, node.text)) ||
                (ts.isPropertySignature(parent) && parent.name === node);
            if (!isOtherName) report("promise", node, node.text);
        }
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "then"
        ) {
            report("promise", node, "a call of `then`");
        }

        if (ts.isPropertyAccessExpression(node) && detachedMembers.has(node.name.text)) {
            report("detached", node, node.name.text);
        }
        // The same names read with a literal key: `Effect["runFork"]`.
        if (
            ts.isElementAccessExpression(node) &&
            ts.isStringLiteralLike(node.argumentExpression) &&
            detachedMembers.has(node.argumentExpression.text)
        ) {
            report("detached", node, node.argumentExpression.text);
        }
        // The same names taken by name, in an import or a destructuring, whatever they are called.
        if (
            ts.isIdentifier(node) &&
            detachedMembers.has(node.text) &&
            (ts.isImportSpecifier(node.parent) || ts.isBindingElement(node.parent)) &&
            (node.parent.propertyName === node ||
                (node.parent.propertyName === undefined && node.parent.name === node))
        ) {
            report("detached", node, node.text);
        }
        // The same names imported on their own and called.
        if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            detachedMembers.has(node.expression.text)
        ) {
            report("detached", node, node.expression.text);
        }
        if (ts.isIdentifier(node) && node.text === "ManagedRuntime") {
            report("detached", node, "ManagedRuntime");
        }

        if (ts.isDefaultClause(node)) {
            const leading = node.statements[0];
            // `default: { value satisfies never; ... }` states it inside a block.
            const first =
                leading !== undefined && ts.isBlock(leading) ? leading.statements[0] : leading;
            // It names the value the switch is on, or the value whose field it is on, and a type
            // that is not `unknown` or `any`.
            const bare = (expression: ts.Expression): string =>
                ts.isParenthesizedExpression(expression)
                    ? bare(expression.expression)
                    : expression.getText(tree);
            const bareType = (type: ts.TypeNode): ts.TypeNode =>
                ts.isParenthesizedTypeNode(type) ? bareType(type.type) : type;
            // A type that holds anything states nothing: `unknown`, `any`, `{}`, `object`, or a
            // union with one of them.
            const says = (type: ts.TypeNode): boolean =>
                type.kind === ts.SyntaxKind.UnknownKeyword ||
                type.kind === ts.SyntaxKind.AnyKeyword ||
                type.kind === ts.SyntaxKind.ObjectKeyword ||
                (ts.isTypeLiteralNode(type) && type.members.length === 0) ||
                (ts.isUnionTypeNode(type) && type.types.some((member) => says(bareType(member))));
            const on = bare(node.parent.parent.expression);
            const states =
                first !== undefined &&
                ts.isExpressionStatement(first) &&
                ts.isSatisfiesExpression(first.expression) &&
                (on === bare(first.expression.expression) ||
                    on.startsWith(`${bare(first.expression.expression)}.`)) &&
                !says(bareType(first.expression.type));
            if (!states) report("switch-default", node);
        }

        if (
            ts.isPropertyAccessExpression(node) &&
            node.name.text === "parse" &&
            isGlobal(node.expression, "JSON")
        ) {
            report("json-parse", node);
        }

        if (ts.isCallExpression(node)) {
            const callee = node.expression;
            const name = ts.isPropertyAccessExpression(callee)
                ? callee.name.text
                : ts.isIdentifier(callee)
                  ? callee.text
                  : undefined;
            if (name === "provideService" && node.arguments.length !== 1) {
                report(
                    "provide-service",
                    node,
                    `provideService with ${node.arguments.length} arguments`,
                );
            }
        }

        const channelType =
            ts.isTypeReferenceNode(node) && channelTypes.has(nameText(node.typeName))
                ? nameText(node.typeName)
                : ts.isImportTypeNode(node) &&
                    node.qualifier !== undefined &&
                    channelTypes.has(rightmost(node.qualifier) ?? "")
                  ? (rightmost(node.qualifier) ?? "")
                  : undefined;
        if (
            channelType !== undefined &&
            (ts.isTypeReferenceNode(node) || ts.isImportTypeNode(node))
        ) {
            const args = node.typeArguments ?? [];
            for (const [index, arg] of args.entries()) {
                if (index === 0) continue;
                // A member of a union, an intersection or parentheses counts as the whole.
                const loose = (type: ts.TypeNode): boolean =>
                    type.kind === ts.SyntaxKind.UnknownKeyword ||
                    type.kind === ts.SyntaxKind.AnyKeyword ||
                    type.kind === ts.SyntaxKind.ObjectKeyword ||
                    (ts.isTypeReferenceNode(type) &&
                        ts.isIdentifier(type.typeName) &&
                        type.typeName.text === "Error") ||
                    ((ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) &&
                        type.types.some(loose)) ||
                    (ts.isParenthesizedTypeNode(type) && loose(type.type));
                if (loose(arg))
                    report(
                        "channel",
                        arg,
                        `${channelType} has ${arg.getText(tree)} in its ${index === 1 ? "error" : "requirement"}`,
                    );
            }
        }

        if (ts.isPropertyAccessExpression(node) && node.name.text === "message") {
            const parent = node.parent;
            const read =
                (ts.isPropertyAccessExpression(parent) &&
                    parent.expression === node &&
                    textMethods.has(parent.name.text)) ||
                (ts.isBinaryExpression(parent) && equality.has(parent.operatorToken.kind)) ||
                ts.isSwitchStatement(parent) ||
                (ts.isCallExpression(parent) &&
                    ts.isPropertyAccessExpression(parent.expression) &&
                    ["test", "exec"].includes(parent.expression.name.text) &&
                    parent.arguments.includes(node));
            if (read && !legacyPlace(file, node)) report("message-text", node);
        }

        if (
            (ts.isPropertySignature(node) ||
                ts.isPropertyDeclaration(node) ||
                ts.isParameter(node)) &&
            ts.isIdentifier(node.name) &&
            brandedNames.has(node.name.text) &&
            node.type !== undefined
        ) {
            const plain = (type: ts.TypeNode): boolean =>
                type.kind === ts.SyntaxKind.StringKeyword ||
                type.kind === ts.SyntaxKind.NumberKeyword ||
                (ts.isUnionTypeNode(type) && type.types.some(plain));
            if (plain(node.type))
                report(
                    "brand",
                    node,
                    `\`${node.name.text}\` is a plain ${node.type.getText(tree)}`,
                );
        }
        if (
            ts.isVariableStatement(node) &&
            isExported(node) &&
            node.declarationList.declarations.some(
                (declaration) =>
                    ts.isIdentifier(declaration.name) && sealedIds.has(declaration.name.text),
            )
        ) {
            report("brand", node, "a sealed id is given a constructor");
        }
        if (
            (ts.isFunctionDeclaration(node) ||
                ts.isClassDeclaration(node) ||
                ts.isModuleDeclaration(node) ||
                ts.isEnumDeclaration(node)) &&
            isExported(node) &&
            node.name !== undefined &&
            sealedIds.has(node.name.text)
        ) {
            report("brand", node, "a sealed id is given a constructor");
        }

        if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) {
            const calls = node.members.filter(ts.isCallSignatureDeclaration);
            checkOverloads(calls, (at, detail) => report("decoder-order", at, detail), local);
            const methods = new Map<string, Array<ts.MethodSignature>>();
            for (const member of node.members) {
                if (!ts.isMethodSignature(member)) continue;
                const key = member.name.getText(tree);
                methods.set(key, [...(methods.get(key) ?? []), member]);
            }
            for (const group of methods.values()) {
                checkOverloads(group, (at, detail) => report("decoder-order", at, detail), local);
            }
        }

        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            // The names of a chain such as `test.only.each`, down to the name it starts from.
            const chain: Array<string> = [];
            let at: ts.Expression = node.expression;
            // Through calls in the chain too: `test.if(true).only`.
            while (ts.isPropertyAccessExpression(at) || ts.isCallExpression(at)) {
                if (ts.isPropertyAccessExpression(at)) chain.unshift(at.name.text);
                at = at.expression;
            }
            if (ts.isIdentifier(at) && ["test", "it", "describe"].includes(at.text)) {
                if (chain.includes("only")) report("skip", node, "a focused test");
                const skipping = chain.some((name) =>
                    ["skip", "todo", "skipIf", "if", "failing"].includes(name),
                );
                if (skipping && commentsNear(tree, node.expression).length === 0) {
                    report("skip", node, `${node.expression.getText(tree)} with no reason`);
                }
            }
        }

        ts.forEachChild(node, visit);
    };

    // What a caller is shown: the types of exported declarations, and of local ones exported by
    // name. A function's body, a constant's value and a private member are not shown, so a
    // reference made and kept inside them is allowed.
    const walkType = (child: ts.Node | undefined): void => {
        if (child === undefined) return;
        const named = ts.isTypeReferenceNode(child)
            ? rightmost(child.typeName)
            : ts.isExpressionWithTypeArguments(child)
              ? rightmost(child.expression)
              : ts.isImportTypeNode(child) && child.qualifier !== undefined
                ? rightmost(child.qualifier)
                : undefined;
        if (named !== undefined && writableTypes.has(named)) {
            report("writable-state", child, `${child.getText(tree)} is shown`);
        }
        ts.forEachChild(child, walkType);
    };
    const walkSignature = (signature: ts.SignatureDeclaration): void => {
        for (const parameter of signature.parameters) walkType(parameter.type);
        walkType(signature.type);
        for (const parameter of signature.typeParameters ?? []) walkType(parameter);
    };
    const shown = (node: ts.Node): void => {
        if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) walkType(node);
        else if (ts.isFunctionDeclaration(node)) walkSignature(node);
        else if (ts.isVariableStatement(node)) {
            for (const declaration of node.declarationList.declarations) shownVariable(declaration);
        } else if (ts.isVariableDeclaration(node)) shownVariable(node);
        else if (ts.isModuleDeclaration(node)) {
            // What a namespace exports is shown with it.
            // In an ambient namespace every member is exported, written so or not.
            const ambient = (ts.getModifiers(node) ?? []).some(
                (m) => m.kind === ts.SyntaxKind.DeclareKeyword,
            );
            let body = node.body;
            while (body !== undefined && ts.isModuleDeclaration(body)) body = body.body;
            if (body !== undefined && ts.isModuleBlock(body)) {
                const inside = new Map<string, ts.Node>();
                for (const statement of body.statements) {
                    if (ts.isVariableStatement(statement)) {
                        for (const declaration of statement.declarationList.declarations) {
                            if (ts.isIdentifier(declaration.name))
                                inside.set(declaration.name.text, declaration);
                        }
                    }
                }
                for (const statement of body.statements) {
                    if (ambient || isExported(statement)) shown(statement);
                    if (
                        ts.isExportDeclaration(statement) &&
                        statement.moduleSpecifier === undefined &&
                        statement.exportClause !== undefined &&
                        ts.isNamedExports(statement.exportClause)
                    ) {
                        for (const element of statement.exportClause.elements) {
                            const local = inside.get((element.propertyName ?? element.name).text);
                            if (local !== undefined) shown(local);
                        }
                    }
                }
            }
        } else if (ts.isClassDeclaration(node)) {
            for (const parameter of node.typeParameters ?? []) walkType(parameter);
            for (const clause of node.heritageClauses ?? []) walkType(clause);
            for (const member of node.members) {
                const name = ts.getNameOfDeclaration(member);
                // A subclass sees a protected member, so only a private one is hidden.
                const hidden =
                    (name !== undefined && ts.isPrivateIdentifier(name)) ||
                    (ts.canHaveModifiers(member) &&
                        (ts.getModifiers(member) ?? []).some(
                            (m) => m.kind === ts.SyntaxKind.PrivateKeyword,
                        ));
                if (hidden) continue;
                if (ts.isIndexSignatureDeclaration(member)) walkType(member);
                if (ts.isPropertyDeclaration(member)) {
                    walkType(member.type);
                    const value = member.initializer;
                    if (
                        value !== undefined &&
                        (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
                    ) {
                        walkSignature(value);
                    }
                } else if (
                    ts.isMethodDeclaration(member) ||
                    ts.isGetAccessorDeclaration(member) ||
                    ts.isSetAccessorDeclaration(member) ||
                    ts.isConstructorDeclaration(member)
                ) {
                    walkSignature(member);
                }
            }
        }
    };
    /** A function's signature, and the signature of a function it returns as its body. */
    const walkFunction = (value: ts.Expression | undefined): void => {
        if (value === undefined || !(ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
            return;
        }
        walkSignature(value);
        if (!ts.isBlock(value.body)) walkFunction(value.body);
    };
    const shownVariable = (declaration: ts.VariableDeclaration): void => {
        walkType(declaration.type);
        walkFunction(declaration.initializer);
    };
    // Every declaration of a name: an interface and a value can share one, and a function can
    // have overloads, and each is shown when the name is exported.
    const declaredAll = new Map<string, Array<ts.Node>>();
    const declare = (name: string, node: ts.Node) =>
        declaredAll.set(name, [...(declaredAll.get(name) ?? []), node]);
    for (const statement of tree.statements) {
        if (ts.isVariableStatement(statement)) {
            for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name)) declare(declaration.name.text, declaration);
            }
        } else if (
            (ts.isInterfaceDeclaration(statement) ||
                ts.isTypeAliasDeclaration(statement) ||
                ts.isFunctionDeclaration(statement) ||
                ts.isClassDeclaration(statement) ||
                ts.isModuleDeclaration(statement) ||
                ts.isEnumDeclaration(statement)) &&
            statement.name !== undefined &&
            ts.isIdentifier(statement.name)
        ) {
            declare(statement.name.text, statement);
        }
    }
    for (const statement of tree.statements) {
        if (isExported(statement)) shown(statement);
        // `export default name`
        if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
            for (const local of declaredAll.get(statement.expression.text) ?? []) shown(local);
        } else if (ts.isExportAssignment(statement)) {
            walkFunction(statement.expression);
        }
        // A value passed on from another module under a sealed id's name is a constructor too.
        if (
            ts.isExportDeclaration(statement) &&
            !statement.isTypeOnly &&
            statement.moduleSpecifier !== undefined &&
            statement.exportClause !== undefined &&
            ts.isNamedExports(statement.exportClause)
        ) {
            for (const element of statement.exportClause.elements) {
                if (!element.isTypeOnly && sealedIds.has(element.name.text)) {
                    report("brand", element, "a sealed id is given a constructor");
                }
            }
        }
        if (
            ts.isExportDeclaration(statement) &&
            statement.moduleSpecifier === undefined &&
            statement.exportClause !== undefined &&
            ts.isNamedExports(statement.exportClause)
        ) {
            for (const element of statement.exportClause.elements) {
                const locals = declaredAll.get((element.propertyName ?? element.name).text) ?? [];
                for (const local of locals) shown(local);
                const isValue = locals.some(
                    (local) =>
                        ts.isVariableDeclaration(local) ||
                        ts.isFunctionDeclaration(local) ||
                        ts.isClassDeclaration(local) ||
                        ts.isModuleDeclaration(local) ||
                        ts.isEnumDeclaration(local),
                );
                const typeOnly = statement.isTypeOnly || element.isTypeOnly;
                if (isValue && !typeOnly && sealedIds.has(element.name.text)) {
                    report("brand", element, "a sealed id is given a constructor");
                }
            }
        }
    }
    visit(tree);
    return violations;
};

// ---------------------------------------------------------------------------------------------
// Running over the repository
// ---------------------------------------------------------------------------------------------

/** The TypeScript sources of the repository: tracked files and new files that are not ignored. */
const sourceFiles = (root: string): Array<string> => {
    const listed = Bun.spawnSync(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", "*.ts", "*.mts"],
        { cwd: root },
    );
    if (listed.exitCode !== 0) {
        console.error(listed.stderr.toString());
        process.exit(2);
    }
    return listed.stdout
        .toString()
        .split("\n")
        .filter(
            (file) => file.length > 0 && !file.endsWith(".d.ts") && existsSync(join(root, file)),
        );
};

export const checkAll = (
    root: string,
    files: ReadonlyArray<string>,
): { readonly violations: ReadonlyArray<Violation>; readonly checked: number } => {
    const violations: Array<Violation> = [];
    let checked = 0;
    for (const file of files) {
        if (rulesFor(file).length === 0) continue;
        checked += 1;
        violations.push(...checkRules(file, readFileSync(join(root, file), "utf8")));
    }
    return { violations, checked };
};

if (import.meta.main) {
    const root = resolve(import.meta.dir, "..");
    const { violations, checked } = checkAll(root, sourceFiles(root));
    for (const violation of violations) {
        console.error(
            `${violation.file}:${violation.line}  [${violation.rule}]  ${violation.message}`,
        );
    }
    console.log(`v3:rules  ${ruleNames.length} rules, ${checked} files`);
    if (violations.length > 0) {
        console.error(`v3:rules  ${violations.length} violation(s)`);
        process.exit(1);
    }
}
