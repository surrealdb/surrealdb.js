# Types before tests

How this port proves that it is correct. `v3/DECISIONS.md` says what must hold. This file says how each kind of property is proved. `v3/TRACE.md` records the proof each decision has.

## The order of proof

A property is proved by the first of these that can prove it.

1. **A type that makes the mistake not compile.** The wrong program cannot be written.
2. **A negative type test.** A line that must fail to compile, marked `// @ts-expect-error <reason>`. It shows that the type in step 1 still rejects the mistake. A type with no negative test is not done.
3. **A property test of pure code.** Random inputs, one stated invariant. For code with no I/O, such as the connection machine and the codecs.
4. **An example test.** One input, one expected output.
5. **An integration test.** A real server, a real socket or a test clock.

Use the first that can prove the property. A run-time test of something a type could prove is a design defect: change the type, add the negative test and delete the run-time test.

A type test runs when its file is type-checked. `bun run v3:target` checks the examples and negative cases of the target, in `packages/tests/surrealdb/typecheck/target`. `bun run v3:types` checks `packages/tests/surrealdb/typecheck` against the source, and `bun run v3:types:built` checks the same files against the built declarations. An unused `@ts-expect-error` is itself an error, so a mistake that starts to compile fails the build.

A negative test must fail for the reason it names. When you add one, remove the mark once and read the compiler's message.

## Techniques

Each technique names the mistake it removes, gives a short shape, and says where its proof stops. Every Effect name below exists in `effect` 4.1.7 and is tagged `@stability stable`.

### 1. A brand for a value the caller supplies

**Removes:** passing one name or token where another is meant, or a plain string where one is meant.

```ts
import type * as Brand from "effect/Brand";
import type * as Redacted from "effect/Redacted";

export type Unbranded<A> = A & { readonly "~effect/Brand"?: never };

export type Namespace = Brand.Branded<string, "surrealdb/Namespace">;
export const Namespace: (name: Unbranded<string>) => Namespace;

export type AccessToken = Brand.Branded<Redacted.Redacted<string>, "surrealdb/AccessToken">;
export const AccessToken: (token: Unbranded<Redacted.Redacted<string>>) => AccessToken;
```

The type is Effect's own brand, so `Schema.String.pipe(Schema.brand("surrealdb/Namespace"))` decodes straight into it. The constructor takes a value that is neither branded nor sealed, so `Namespace(Database("main"))` and `Namespace(sessionId)` do not compile. The full `Unbranded` also forbids the key of a sealed id, and is declared beside that key.

The constructor is written in the client and is not `Brand.nominal`. Importing `effect/Brand` as a value loads 81 compiled modules, four of them Effect's schema modules, and the core entry must not load those. `Brand` is imported as a type only. The validating constructors, which need those modules, belong in the `./schema` entry.

`@surrealdb/connection` imports nothing from Effect, so it declares the same structure itself for the one brand it shares with the client, the id of a live query. A type test asserts with `Types.Equals` that the two are the same type.

**Stops at:** a brand is still its base type. A branded string is accepted where a plain `string` is wanted. A brand says what a value is for, not that it is well formed: a value that arrives from outside is checked where it enters.

### 2. A sealed id for a value only the SDK makes

**Removes:** making up the id of a call, a socket, a session or a transaction.

```ts
declare const sealed: unique symbol; // never exported
export type Sealed<A, Key extends string> = A & { readonly [sealed]: Key };
export type CallId = Sealed<number, "surrealdb/CallId">;
```

An Effect brand is open: its key is a public string, and `Brand.nominal<Any>()` makes a constructor for any brand with no type assertion in the caller's code. So an id that must not be made up is not an Effect brand. Its key cannot be named outside the package, it has no constructor, and `Brand.nominal<CallId>()` does not compile. It is made by one commented type assertion, where the machine counts or the client reads a frame.

**Stops at:** a type assertion still makes one. `bun run v3:rules` refuses an assertion that no comment explains, and review covers the rest.

### 3. A capability is a requirement

**Removes:** calling something the transport cannot do. In 2.x this was a run-time error.

```ts
export interface LiveShape extends Granted<"live"> {
    readonly notifications: (id: LiveQueryId) => Stream.Stream<LiveNotification, SurrealLiveClosedError>;
}
export class Live extends Context.Service<Live, LiveShape>()("surrealdb/Capability/Live") {}

// The operation needs the capability, so it appears in R.
readonly live: (what: Table) => Effect.Effect<LiveHandle<unknown>, CallFailure, Scope.Scope | Capability.Live>;

// The layer of a transport provides what that transport can do.
layerWebSocket: (url: WebSocketUrl) => Layer.Layer<Surreal | Capability.All, StartupFailure>;
layerHttp: (url: HttpUrl) => Layer.Layer<Surreal, StartupFailure>;
```

A program that uses a live query needs `Capability.Live`. Over HTTP nothing provides it, so the program does not compile. The service's value is the transport's own implementation of that capability: its operations, declared in `transport/Transport.ts`, and the `ConnectionId` of the transport that granted it, an instance of a private class, so a value written by hand does not compile.

`Surreal.layer` needs a transport. Compose it with `Layer.provideMerge`, which keeps the transport's capabilities in the output. `Layer.provide` would hide them.

An operation can need a capability and also depend on the server's version. Then it has the capability in R and `SurrealUnsupportedFeatureError` in E.

For the optional HTTP body grant, `await SurrealClient.connect(HttpQueryBudget.layer(url))` allows `client.runEffect(HttpQueryBudget.send(request))`. The same call on a client made with `await SurrealClient.connect(url)`, a WebSocket client or an engine client fails at compile time. `HttpQueryBudget.layer("ws://localhost:8000")` also fails. Only the opt-in layer gains the extra service. Supplying another client's grant, another endpoint service or another client fails at run time with `SurrealUsageError` and `other-connection` before dispatch.

**Stops at three things.**
- What depends on the server's version is known only after connecting, and stays a run-time error.
- The type proves that some transport in the context has the capability. It does not prove that it is the same connection as the client. A program that provides two transports can pair one's client with the other's capability. The operation checks this when it runs and fails with `SurrealUsageError` before anything is sent.
- A capability's key is exported, so that another transport or a test can provide one. So it can also be provided by hand. The key keeps a capability from being assumed by accident. It does not stop a program that sets out to supply one.

### 4. A requirement that belongs to one region of the program

**Removes:** using a transaction's handle, or a call made from it, outside its own transaction.

```ts
export interface Transaction<in out Region> {
    readonly [TransactionTypeId]: Types.Invariant<Region>;
}
export interface TransactionHandle<in out Region> extends Queryable<Transaction<Region>> {}

declare const RegionBound: unique symbol; // never exported
type RegionBound = typeof RegionBound;

readonly withTransaction: <A, E, R>(
    body: <Region extends RegionBound>(tx: TransactionHandle<Region>) => Effect.Effect<A, E, R | Transaction<Region>>,
) => Effect.Effect<A, E | TransactionFailure, Exclude<R, Transaction<RegionBound>> | Capability.Transactions>;
```

`Region` is a type parameter of the body. Only the body can see it, and the requirement is invariant in it. Every call on the handle needs `Transaction<Region>`. So the call can only be run inside this body, and anything that holds the region, whether the handle, a call that was not run, a stream, or a function over them, cannot be the body's answer: the answer's type would have to name a type that does not exist outside.

Three weaker shapes were tried and are recorded so that they are not tried again.
- A handle with a covariant region parameter: the handle could still be returned, because the region widened to `unknown`.
- A requirement with no region, `Queryable<Transaction>`: a handle or an unrun call could be returned and then run inside a different transaction.
- An invariant region on the handle only: the handle could not be returned, but an unrun call, a function over the handle, and the handle under its wider type `Queryable<Transaction>` all could.

When the compiler infers what a body needs, it puts the region's bound in for the region, so the body's own transaction appears as `Transaction<RegionBound>`. The bound has no exported name, so `Exclude` removes that and nothing else; a program that sets out to can still read it out of the type of `withTransaction`. A body declared apart from the call takes the type `TransactionBody<A, E, R>`: one declared with an unbounded region of its own needs `Transaction<unknown>`, which nothing removes, so its program does not compile where it is run (`bodyDeclaredApart`, `unboundedBodyNeedsMore`). With `Exclude<R, Transaction<unknown>>`, a service of the caller's keyed by `Transaction<unknown>` was removed too, and its requirement lost: `packages/tests/surrealdb/typecheck/target/api-examples.ts`, `unrelatedServiceKept`.

Code that works on a session and in a transaction alike takes `Queryable<R>` and returns effects that need `R`.

**Stops at:** the point where the requirement is met. Inside the body it is met, so code there can build something that runs later and asks for nothing. Four ways compile, all with stable exports and no type assertion:

- taking the context with `Effect.contextWith` and attaching it to a call with `Effect.provideContext`;
- registering a finalizer in an outer scope with `Effect.addFinalizer`;
- turning a stream of rows into a pull or an iterator with `Stream.toPull` or `Stream.toAsyncIterableEffect`;
- forking a fiber.

A fifth needs no captured context: a function generic in the region, handed the handle, can name the region and provide `Transaction<Region>` itself, with `Context.Service` and the one-argument `Effect.provideService`. What it returns needs nothing, and can leave the body: `packages/tests/surrealdb/typecheck/target/api-examples.ts`, `regionMetByHand`. The type stops a call being run outside its body by accident, not by a program that sets out to.

A sixth widens instead of providing: a call that was not run, held as an `Effect` that needs `unknown`, can be the body's answer, because `Effect` is covariant in what it needs and any service meets `unknown`: `packages/tests/surrealdb/typecheck/target/api-examples.ts`, `widenedCallLeaves`. The handle cannot be widened to `Queryable<unknown>`: `Queryable` carries its `R` in an invariant member (`packages/tests/surrealdb/typecheck/target/api-negative.ts`, `stashed`). But it can be widened to any other type with the calls it uses, such as `{ readonly select: (what) => Effect.Effect<unknown, CallFailure, unknown> }` or a `Pick` of it, because each call is covariant in what it needs: `packages/tests/surrealdb/typecheck/target/api-examples.ts`, `structuralHandleLeaves`. The member stops only the SDK's own type being used for that. A region read out of the type of `withTransaction` with `Parameters` can be named the same way as in a generic function.

The requirement of an Effect is a value that can be captured, so no type closes these. The handle is therefore revoked at run time. The check is made when a call or a stream runs, not when it is built, and a call that runs after its transaction has ended fails with `SurrealUsageError` before anything is sent.

### 5. Witness types for the state of a call, owned by one machine

**Removes:** writing a call twice, writing a user call before the connection is ready, reporting a written call as not sent or one that was never handed to the socket as sent, and mixing the ids of two machines. No Effect is involved.

```ts
// A machine exists only inside this callback. `Owner` is a type that only the callback can name.
export const withMachine: <A>(use: <Owner>(machine: ConnectionMachine<Owner>) => A) => A;

// In call.ts. The classes are exported as types only, so nothing else can construct one.
class WaitingRecord<Owner, From extends Origin> { readonly #state = "waiting"; /* id, origin, request */ }
class TicketRecord<Owner, From extends Origin> { readonly #owner: object; /* the call, its socket */ }
class WrittenRecord<Owner, From extends Origin> { readonly #state = "written"; /* id, origin, generation */ }

// A send is offered as a ticket, through a gate; only a ticket becomes a written call.
export const offer: <Owner, P extends OpenPhase, From extends WritableIn<P>>(
    gate: Gate<Owner, P>,
    call: WaitingCall<Owner, From>,
) => Ticket<Owner, From>;
export const attempt: <Owner, From extends Origin>(ticket: Ticket<Owner, From>) => WrittenCall<Owner, From>;

// The only sources of a settle command. Each takes a call in the one state it is true for.
export const unavailable: <Owner>(call: WaitingCall<Owner>, reason: UnavailableReason) => SettleCommand<Owner, OutcomeFor<"waiting">>;
export const terminated: <Owner>(call: WrittenCall<Owner>, reason: TerminationReason) => SettleCommand<Owner, OutcomeFor<"written">>;
export const answered: <Owner>(call: WrittenCall<Owner>, reply: Reply) => SettleCommand<Owner, OutcomeFor<"written">>;
```

`WritableIn<"ready">` is every origin. `WritableIn` of anything else, including a phase that is not known, is `"internal"`. `OutcomeFor<"waiting">` holds only the outcome with `sent: false`, and `OutcomeFor<"written">` only outcomes with `sent: true`. A record, a ticket, a settle command and a `Passed` piece of evidence are instances of classes with a private field, which `call.ts` exports as types only. So the rest of the package cannot build one, and the machine has no way to make a call written except from a ticket, or to settle one except through these functions. A private field is what makes this hold against a copy: a spread does not copy it, so `{ ...userCall, origin: "internal" }` is not a record.

Every type carries `Owner`, invariantly. `withMachine` calls its callback with a machine whose owner is a type the callback alone can name, so an id, a generation, a ticket or evidence of one machine does not fit another, and none of them can be the callback's answer. A machine is made inside the effect that runs a connection, so two connections have two owners.

The handshake ends on evidence. A call of the handshake is registered for a step, `version`, `authenticate` or `restore`. A result for it carries `Passed<Owner, Step>`, and `handshake-done` takes `version: Passed<Owner, "version">`, `authentication: Passed<Owner, "authenticate"> | "unauthenticated"` and `restored: ReadonlyArray<Passed<Owner, "restore">>`. The evidence of one step does not fit another, and there is no flag to pass instead.

**Stops at four things.** TypeScript has no linear types: after `attempt(ticket)` the old ticket still exists, so the machine accepts a ticket once, by identity, and only the one it offered last. A ticket, a piece of evidence and its machine are compared by reference at run time too, for a value that came from JavaScript or an assertion; an id and a generation are numbers on the wire and cannot be. The machine cannot see that the driver called `send`, or checked an answer before giving its evidence back: that is the driver's word, and the fault tests drive it honestly and dishonestly. And the library type of `Object.assign` says that its result has the type of every argument, so `Object.assign({}, ticket)` is typed as a ticket though it is not one: the identity check refuses it, and nothing in the machine calls `Object.assign`.

### 6. A variant carries only its own fields

**Removes:** reading a field the current state does not have, and combinations of fields that mean nothing.

```ts
type State<Owner> =
    | { readonly phase: "connecting"; readonly waiting: Map<CallId<Owner>, WaitingCall<Owner, "user">> }
    | {
          readonly phase: "handshaking";
          readonly generation: Generation<Owner>;
          readonly waiting: Map<CallId<Owner>, WaitingCall<Owner, "user">>;
          readonly due: Map<CallId<Owner>, WaitingCall<Owner, "internal">>;
          readonly written: Map<CallId<Owner>, WrittenCall<Owner, "internal">>;
          readonly restores: Set<CallId<Owner>>;
          readonly evidence: Set<Passed<Owner>>;
      }
    | {
          readonly phase: "ready";
          readonly generation: Generation<Owner>;
          readonly due: Map<CallId<Owner>, WaitingCall<Owner, "user">>;
          readonly written: Map<CallId<Owner>, WrittenCall<Owner, "user">>;
      }
    | { readonly phase: "closed"; readonly reason: ClosedReason };
```

There is no generation without a socket. There are no written calls without a socket, so when a socket ends its written calls must be settled: the next state has nowhere to keep them. A call that is `due` has not had its attempt: when its socket ends, a user call waits again and a call of the handshake, which belongs to that socket, is unavailable. During the handshake only its own calls are due and user calls wait; the ready phase has no room for a call of the handshake, nor for evidence, which is spent when it is entered. Nothing exists in `closed` but the reason.

The same rule removed a field from an error. `SurrealTimeoutError` had `phase` and `sent`, which could disagree. It now has `sent` alone.

### 7. An exact error union on every operation

**Removes:** a failure the caller did not know about, and a documented failure that cannot happen.

```ts
export class SurrealTimeoutError<const Sent extends boolean = boolean> extends Data.TaggedError(
    "SurrealTimeoutError",
)<{ readonly sent: Sent }> {}

// In a union the timeout is two members, so a check of `sent` narrows it.
export type TransportFailure = /* ... */ | SurrealTimeoutError<true> | SurrealTimeoutError<false>;

// In a type test: equality, not assignability.
const exact: Types.Equals<Effect.Error<typeof selected>, CallFailure> = true;
```

The union is written on the public signature, so a change in the implementation that adds a failure does not compile. The equality test fails when a tag is added or removed, which forces the test, the documentation and the callers to change together. `Effect.catchTag` then narrows by tag, and a tag that cannot occur is rejected.

The parameter is `const`. Without it, a timeout written inline where a failure is expected is inferred as `SurrealTimeoutError<boolean>`, which is a member of no union. With it, the literal is kept. A timeout built from a boolean that is not known still fits no union, so the code that builds one has to branch on the machine's answer.

A type parameter ties an error to a fact. `SurrealTransactionOutcomeUnknownError` takes a cause of `SurrealCallTerminatedError | SurrealTimeoutError<true>`: it cannot be built from a timeout that was never sent. A type parameter also keeps an impossible failure out: `LiveHandle<A, E>` has a decode error in its events only when the query was given a decoder.

**Stops at:** the class is public, so its `sent` can be given any value. That the value is the machine's answer is tested under a test clock.

### 8. A complete table instead of a `switch` with a default

**Removes:** a new member of a union that nothing handles.

```ts
type FixedDelivery = { readonly [Tag in Exclude<SurrealError["_tag"], "SurrealTimeoutError">]: Delivery };

export const delivery = {
    SurrealConnectError: "never-sent",
    SurrealTimeoutError: "by-sent-field",
    SurrealQueryError: "answered",
    // one entry per tag
} as const satisfies FixedDelivery & { readonly SurrealTimeoutError: "by-sent-field" };
```

A missing tag, an extra key and a wrong kind of value do not compile. Where a `switch` reads better, it has no `default`, or its `default` is `value satisfies never` or `value satisfies` the members that are meant to fall through.

### 9. One list is the source of truth

**Removes:** a union and the table or decoder for it drifting apart.

```ts
export const serverFeatures = ["sessions", "transactions", "query-streaming"] as const;
export type ServerFeature = (typeof serverFeatures)[number];
```

A field that names a member of a known set has that set's type, never `string`.

### 10. A template literal type for an address

**Removes:** giving a transport an address of the wrong scheme.

```ts
export type WebSocketUrl = `ws://${string}` | `wss://${string}`;
export const isWebSocketUrl: (url: string) => url is WebSocketUrl;
```

A literal is checked by the compiler. A string from configuration goes through the guard first. The same idea keeps an option out of a transport that has no use for it: `HttpConfig` has `reconnect?: never`.

**Stops at:** the scheme. The guard also rejects text that cannot be read as a URL. Whether the address answers is known when the transport dials.

### 11. Decode once, at the boundary, and never drop a decoder

**Removes:** a caller choosing the type of an answer, `unknown` or a type assertion reaching core code, and a decoder that is passed but not used.

```ts
export type AnyDecoder =
    | Schema.ConstraintDecoder<unknown, NonNullable<unknown>>
    | StandardSchema.StandardSchemaV1<unknown, unknown>;

readonly query: {
    <D extends AnyDecoder>(query: string | BoundQuery, options: QueryFields & WithDecoder<D>): Answer<D, CallFailure, R>;
    <const O extends QueryOptions>(query: string | BoundQuery, options?: QueryOptions & O & NoIndexSignature<O> & OnlyKeysOf<O, QueryOptions>): Effect.Effect<ReadonlyArray<unknown>, CallFailure, R>;
};
```

An answer is `unknown` until a decoder has run. There is no `select<T>()`. An operation that takes a decoder returns the decoder's type, adds `SurrealDecodeError` to E and adds the decoder's services to R.

The bound uses no `any`. A schema that can only encode has `unknown` for its decoding services, and `unknown` is not assignable to `NonNullable<unknown>`, so such a schema is rejected and `unknown` cannot reach R.

Where a call has a form with a decoder and one without, the form with the decoder is declared first, and the options of the other form say `decoder?: never`: `QueryOptions` extends `WithoutDecoder`, and the form with the decoder takes the fields alone, `QueryFields`. Otherwise an options object that holds a decoder, especially one held in a variable, matches the form without one, and the decoder, the decode error and the decoder's services all vanish without an error. For the same reason a parameter that accepts any object is never placed where the options could go. The bindings of a query and the content of a record or an edge travel inside the options object: as an optional parameter of their own, they would swallow an options object passed in their place.

Each form without a decoder is generic in its options, so that it can see what it is given: it refuses a type with a string index signature, which could hold anything, and a key the options do not have, which an object literal's own check would otherwise refuse. Each exported options type also says it holds no decoder, so a variable declared with one cannot carry a decoder in.

**Stops at:** what the compiler can see. A helper that returns an options object under a type without `decoder` hides the field, and the call then takes the form without one. So an operation reads its decoder from the options when it runs, and uses one that is there whichever form was chosen (`hidden-decoder`, below); the decoder's services were hidden with it, and decision 36 states that limit. The decoder itself needs tests that it rejects malformed input. Options typed `object` or `{}` still pass where all the fields are optional, as for `query`. And a function that forwards options of a type parameter, `<T extends ContentOptions>(o: T) => db.create(person, o)`, does not compile: the check of its keys waits for `T`, so such a function takes the options type itself.

### 12. A read-only view of what the caller may watch

**Removes:** a caller writing state that belongs to the SDK.

```ts
export interface Subscribable<out A> {
    readonly current: Effect.Effect<A>;
    readonly changes: Stream.Stream<A>;
}
```

A `SubscriptionRef` can be set by whoever holds it. The connection's status and the id of a live query are shown as a `Subscribable`, backed by a `SubscriptionRef` that stays private.

### 13. A helper that distributes over a union

**Removes:** a generic type that collapses a union and so cannot be narrowed.

```ts
export type Waiting = { readonly [From in Origin]: WaitingCall<From> }[Origin];
```

`WaitingCall<Origin>` is one type whose `origin` is a union, and checking `origin` does not narrow it. `Waiting` is a union of two types, and checking `origin` picks one. The opposite holds for a type that must be safe when its argument is a union: `WritableIn` and `OutcomeFor` wrap their argument in a tuple so that they do not distribute, and give the narrowest answer when the argument is not known.

### 14. A fiber is made through a handle that needs a scope

**Removes:** a fiber that outlives the client. For the `transport` and `client` lanes.

`FiberHandle.make` and `FiberSet.make` need `Scope` in R and interrupt their fibers when the scope closes. The reconnect loop, the heartbeat and the readers of live queries are run through them, so "no detached work" is a requirement that the compiler tracks.

**Stops at:** that no fiber is left is still asserted by a test after the client closes.

### 15. A typed statement whose arguments, answer and errors come from its hooks

**Removes:** running a statement with a binding missing or of the wrong type, choosing the type of its answer, and dropping an error the producer declared. For the `client` lane, and for any producer of statements.

```ts
export type Work<A> = Ok<A> | Err<Tagged> | Effect.Effect<A, Tagged, NonNullable<unknown>>;

export interface Statement<Args extends ReadonlyArray<unknown>, B extends Work<Bindings>, O extends Work<unknown>, F extends Classifier> {
    readonly "~surrealdb/statement": 1;
    readonly text: string;
    readonly bind: (...args: Args) => B;
    readonly decode: (results: ReadonlyArray<unknown>) => O;
    readonly classify: F; // false, or (error: ServerFailure) => Tagged
}

export type Execute<R> = <Args extends ReadonlyArray<unknown>, B extends Work<Bindings>, O extends Work<unknown>, F extends Classifier>(
    statement: Statement<Args, B, O, F>,
    ...args: NoInfer<Args>
) => Effect.Effect<ValueOf<O>, ExecuteFailure<B, O, F>, R | NeedsOf<B> | NeedsOf<O>>;
```

`NoInfer` makes the statement decide the arguments: they are checked at the call, not inferred from it. Each of `ValueOf`, `FailureOf` and `NeedsOf` distributes over the union a hook returns, so a hook that gives a plain record on one branch and an effect on another keeps both. `classify: false` keeps the server's ten kinds; a function replaces them with what it returns, so a kind it keeps stays and a kind it maps is gone. Transport failures never reach it. `NonNullable<unknown>` admits any service and `never`, and refuses `unknown`, so no hook can put `unknown` in R. `statement({ ... })` types the hooks in context, so a classifier's errors keep their tags, and freezes the value.

The declarations are ordinary: no content mapper, no TypeScript 7.1. `typecheck/client/statement-portable.ts` writes a statement as a generator would, with a type-only import and no Effect, and `unit/client/floor.test.ts` compiles every type test against the built declarations under TypeScript 5.9 when one is installed.

**Stops at:** what the text does. That the text has as many statements as `decode` reads, and that every binding the text names is given, are facts of SurrealQL, which the SDK does not parse: the producer tests them, and `decoder-runs` below names the check. A hook can still lie about the answer it gives at run time; its type is what it says.

## The A, E and R rules

**A, the answer.**
- `unknown` when no decoder ran. Otherwise the decoder's own type.
- Never a type the caller chose with a type parameter.
- An id, name or token in an answer is branded or sealed.
- Never a mutable reference to the SDK's state.

**E, the failure.**
- A union of tagged errors from `v3/SHAPE.md`, and nothing else. Never `unknown`, `Error` or `any`.
- Exact for each operation, written on the public signature, and checked by equality in a type test. No tag that cannot occur.
- `never` when the operation cannot fail.
- A typed failure is never turned into a defect. A defect is never turned into a typed failure.
- A tag's meaning is in its type. Nothing is read out of a message string.

**R, the requirement.**
- Service keys only. A capability the operation needs. `Scope` for a lifetime. The transaction for a call inside one. The services of a decoder.
- Inferred from use where it can be, so that it cannot be forgotten.
- A layer removes what it provides. A requirement left over is a compile error where the program is run.
- A capability is never a `Context.Reference`. A reference has a default, so nothing forces the wiring.
- `any` and `unknown` never reach E or R.

**Providing a service.** Use `Layer.succeed(key, value)`, `Context.make(key, value)` or the one-argument form `Effect.provideService(key)(value)`, and build the value with `Key.of(value)` when you want the strictest check. They check the value against the service's shape. `Effect.provideService(key, value)` and `Effect.provideService(effect, key, value)` do not: they infer the shape from the value as well, and `Context.Key` is covariant in its shape, so a value of a wider type is accepted. A plain string passes where the shape has a brand. Checked against 4.1.7.

**Importing Effect in the client.** Import each module by its own path, `effect/Data`, never the `effect` barrel. The barrel loads 256 compiled modules, the schema modules among them. `bun run v3:imports` checks this, and checks that no entry of the client but `./schema` loads a schema module. It reads the source with the TypeScript parser and refuses what it cannot read: import an Effect module at the top of the file, use it by its own name, and do not load one with a dynamic import, read it with a computed key or pass it around as a value. An import written `import { type X } from` still loads its module under `verbatimModuleSyntax`: write `import type`. An export that is not tagged stable is refused unless `v3/UNSTABLE.md` has a complete row for it (decision 6). One import is exempt. An Effect Schema is not a Standard Schema and has no way to decode by itself, so the core's decoder loads `effect/SchemaParser` by a dynamic import, the first time it is given an Effect Schema.

**One copy of the client.** A class, a service key or a sealed key that exists twice is two different things: `instanceof` fails and the types do not match. So an entry other than the core imports the core by the package's own name, `surrealdb`, and never by a relative path, not even for a type: the declarations of the entry would then repeat the private key of a sealed id or of the transaction. It does not import `@surrealdb/sqon` or `@surrealdb/connection` either, which are built into the core. `bun run v3:imports` checks the source, and the build refuses a bundle that holds anything from outside the entry's own directory.

## What types do not prove

A type cannot prove these, so each stays a check at run time, named here, with the test that covers it. `v3/TRACE.md` holds the state of each test. A check that is not named here is not needed, or is a defect: a run-time check of something a type proves is removed with its test.

| Check | What it does at run time | Why no type can | Test |
| --- | --- | --- | --- |
| `transaction-revoked` | A call or stream of a transaction checks, when it runs and when it is admitted to be sent, that it carries its own transaction's lease and the lease is live; otherwise `SurrealUsageError` `transaction-ended`, before anything is sent | A requirement met inside the body can be captured: a context attached with `Effect.provideContext`, a finalizer in an outer scope, `Stream.toPull`, `Stream.toAsyncIterableEffect`, a forked fiber, a region named by a generic function (technique 4) | `unit/client`: one test per route, each checking the error and that nothing was sent |
| `other-connection` | An operation compares the `ConnectionId` of each capability it uses with the client's, by reference; otherwise `SurrealUsageError` `other-connection`, before anything is sent | A context can hold two transports, and a capability's key is exported (technique 3) | `unit/client`: a WebSocket client given an engine's capability |
| `server-version` | An operation that depends on the server's version fails with `SurrealUnsupportedFeatureError`, before anything is sent | The version is known only after connecting | the ported suites on older servers |
| `hidden-decoder` | An operation reads its decoder from the options when it runs, and uses one that is there whichever form the compiler chose; the answer is kept as `unknown` only when there is none | A helper can return the same object under a type without the field (technique 11); both forms are one function at run time, so a refusal of a `decoder` key cannot be written (decision 36) | `unit/client/decoder.test.ts` |
| `wire-check` | A value is refused when the wire cannot represent it: a `Map`, a symbol key, a cycle | The values are `unknown` | `unit/values` |
| `wire-read` | A frame from the server is read, checked and refused when it is malformed; a detail of an unknown kind is `undefined` | What a server sends is not typed | `unit/values`, `unit/client` |
| `decoder-runs` | A decoder rejects an answer that does not fit, and a statement's `decode` reads as many statements as the text has | A decoder is the caller's code | `unit/client`, and the producer's own tests |
| `stale-input` | The machine ignores an input of the wrong phase, of an older socket or for a call it does not hold, and changes nothing | The phase changes as the machine runs | `unit/machine`, the example tests and the property |
| `ticket-identity` | The machine accepts a `sent` input only for the ticket it offered last, of its own, of the open socket, once | A ticket can be kept and used again, or copied with `Object.assign` (technique 5) | `unit/machine` |
| `evidence-identity` | `handshake-done` is accepted only when every piece of evidence is the machine's own, of this socket, unused and of its step, every restore call of the socket is among it, and no call of the handshake is outstanding | Evidence can be kept and used again; a cancelled call is a fact of the run | `unit/machine` |
| `machine-owner` | A ticket or evidence of another machine is ignored | An owner is erased by an assertion or in JavaScript | `unit/machine` |
| `once` | No call is written twice and every call ends once, across any sequence of inputs | No linear types | `unit/machine`: the property, and the mutants it refuses |
| `send-honest` | The driver hands each ticket's frame to `socket.send` once, and reports the attempt whether it returned or threw | The machine cannot see the socket | `fault`: an adapter whose `send` throws with two frames queued; re-entrance |
| `sent-is-machine` | The `sent` of a timeout is the answer the side that owns the write gave when the call was withdrawn: the machine's, under `Surreal.layerWebSocket`. Under `Surreal.layer` the client hands the deadline to the transport, which answers it in the same way. Where no side could know, it is `true`: the outcome is unknown, never "not sent" for a call that may have been written (decision 19, as ruled at the second milestone review) | The error class is public | `fault`, issue #753 |
| `frozen` | An outcome, its evidence, a settle command, the `delivery` table and an error the SDK emits are frozen, so a mutable view cannot rewrite them | TypeScript lets a cast-free mutable view write a `readonly` field | `unit/machine`, `unit/client` |
| `order-and-time` | Reconnect, the handshake, timeouts, the heartbeat and what happens first | Time is not a type | `fault`, under a test clock |
| `release` | A resource is released when a fiber is interrupted, and no fiber outlives the client | A fork can be detached inside any effect | `fault` |
| `conflict-atomic` | A conflict is repeated only for the two atomic units, and only when the server reports it for the transaction | What was applied is a fact of the server | `integration` |
| `tag-names` | Each error class carries the tag of its own name | A string is not checked against a class name | `unit/client/errors.test.ts` |
| `round-trip` | A value survives encoding and decoding | | `unit/values` |
| `server-answers` | What a real server answers, and the SurrealQL the SDK builds | | `integration`, `conformance` |
| `size` | Size and speed | | `bun run v3:size` |

Where two reports proposed a technique for the same hole, the one adopted is in the decision it serves: decision 18 and 31 for the send boundary, the owner and the handshake; decision 30 for capabilities; decision 33 for the region; decision 36 for the decoder; decision 37 for retry; decision 11 for the statement.

## The reviewer's checklist

1. Is a `string` or `number` standing where a brand, a sealed id or a known union exists?
2. Is the same list of literals written in two places?
3. Is there a `switch` with a `default`, or a table not checked with `satisfies`?
4. Is there a pair of fields that can disagree, or a field that exists in only some states?
5. Is there a type assertion or `any` that is not at a commented boundary?
6. Is there a `throw`, an `Error`, or an E of `unknown` or `any`?
7. Does a public operation lack a declared, exact E with an equality test? Does it declare a failure that cannot happen?
8. Does a service offer something its transport cannot do, instead of a capability?
9. Is a `Context.Reference` used where a required service is meant?
10. Is a `Scope` left in R by accident, a resource taken without `Effect.acquireRelease`, or a fiber forked outside a `FiberHandle`, a `FiberSet` or a scope?
11. Is a service provided with the two-argument or three-argument `Effect.provideService`?
12. Where a call has two forms, is the form with the decoder first, and does the other say `decoder?: never`? Is there an optional parameter of type `unknown` or of a bindings type in front of the options?
13. Does the caller get a `SubscriptionRef`, or anything else it could write, to state the SDK owns?
14. Is `effect` imported from the barrel in client code, or `effect/Schema` or `effect/Brand` imported as a value outside the `./schema` entry? Does an entry reach the core by a relative path?
15. Does a new rule have a negative type test, does the file that holds it get type-checked, and does the test fail for the reason it names?
16. Is there a run-time test of something a type could prove?
17. Does `v3/TRACE.md` have the row?

## Names

These are used above and exist in `effect` 4.1.7 with the stable tag, but for `StandardSchema.StandardSchemaV1`, which has no tag of its own in a module that is tagged stable, and is the one exception `bun run v3:imports` allows: `Brand.Branded`, `Context.Service`, `Context.Key`, `Context.make`, `Context.Reference`, `Data.TaggedError`, `Effect.Error`, `Effect.Services`, `Effect.provide`, `Effect.provideService`, `Effect.catchTag`, `Effect.acquireRelease`, `FiberHandle.make`, `FiberSet.make`, `Layer.succeed`, `Layer.provide`, `Layer.provideMerge`, `Layer.Success`, `Layer.Error`, `Layer.Services`, `Redacted.Redacted`, `Schema.ConstraintDecoder`, `Schema.brand`, `StandardSchema.StandardSchemaV1`, `Stream.Error`, `Stream.Services`, `SubscriptionRef.SubscriptionRef`, `Types.Equals`, `Types.Invariant`.

These do not exist in 4.1.7 and must not be written: `Context.Tag`, `Context.GenericTag`, `Effect.Tag`, `Effect.Service`, `Brand.refined`, `Schema.TaggedErrorClass`, `Schema.filter`, `Schema.pattern`, `Schema.decodeUnknown`. `Newtype` exists but is tagged unstable.
