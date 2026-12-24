import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

/** Only the application supervisor waits for the noncancelable native open.
 * The client registers its finalizer first. Whichever observes the other
 * side's completion takes responsibility for exactly one release. */
export const acquireSupervised = <A extends object, E>(
    connect: Effect.Effect<A, E>,
    startup: Scope.Scope,
    release: (resource: A) => Effect.Effect<void>,
): Effect.Effect<A, E, Scope.Scope> =>
    Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
            const closed = yield* Deferred.make<void>();
            let abandoned = false;
            let acquired: A | undefined;
            yield* Effect.addFinalizer(() =>
                Effect.suspend(() => {
                    abandoned = true;
                    return Effect.andThen(
                        Deferred.succeed(closed, undefined),
                        acquired === undefined ? Effect.void : release(acquired),
                    );
                }),
            );
            if (abandoned) return yield* Effect.interrupt;
            const task = Effect.uninterruptible(
                Effect.flatMap(connect, (engine) => {
                    if (abandoned) return Effect.andThen(release(engine), Effect.interrupt);
                    acquired = engine;
                    return Effect.succeed(engine);
                }),
            );
            const opening = yield* Effect.forkIn(task, startup, { startImmediately: true });
            const resource = yield* restore(
                Effect.raceFirst(
                    Fiber.join(opening),
                    Effect.andThen(Deferred.await(closed), Effect.interrupt),
                ),
            );
            if (abandoned) return yield* Effect.interrupt;
            return resource;
        }),
    );
