/**
 * Exact type tests of what a restore reports (decision 24): the report of one session, the
 * restore call it dropped, and the connection's status view that holds the reports. Nothing here
 * runs.
 */
import type * as Types from "effect/Types";
import type { AccessToken, RefreshToken, SessionId } from "../../../../sdk/src/Brand.ts";
import type { ServerFailure } from "../../../../sdk/src/errors.ts";
import type { StatusView } from "../../../../sdk/src/Surreal.ts";
import type {
    ConnectionStatus,
    DroppedRestore,
    Restored,
    RestoredAuthentication,
    RestoreRefusal,
    Subscribable,
} from "../../../../sdk/src/transport/Transport.ts";

/** A report holds exactly these members, each read-only and of exactly this type. */
export const restoredExact: Types.Equals<
    Restored,
    {
        readonly session: SessionId | undefined;
        readonly authentication: RestoredAuthentication;
        readonly refusals: ReadonlyArray<RestoreRefusal>;
        readonly dropped?: ReadonlyArray<DroppedRestore>;
        readonly access?: AccessToken;
        readonly refresh?: RefreshToken | undefined;
    }
> = true;

declare const report: Restored;

// @ts-expect-error a report is read-only: its list of refusals cannot be pushed to
export const pushRefusal = (refusal: RestoreRefusal) => report.refusals.push(refusal);

/** A dropped restore call names its method, the variable of a refused `let`, and the refusal. */
export const droppedExact: Types.Equals<
    DroppedRestore,
    {
        readonly method: "attach" | "use" | "let";
        readonly variable?: string;
        readonly error: ServerFailure;
    }
> = true;

// @ts-expect-error only a restore call is dropped: a `signin` is not one
export const droppedSignin: DroppedRestore["method"] = "signin";

/** The status view's `restored` is a read-only view of read-only reports, and nothing else. */
export const restoredView: Types.Equals<
    StatusView["restored"],
    Subscribable<ReadonlyArray<Restored>>
> = true;

/**
 * The view is the connection's status beside it, the restores, the last failure to connect and
 * the last failed renewal before expiry (ruling 4), and holds no other member.
 */
export const viewKeys: Types.Equals<
    Exclude<keyof StatusView, keyof Subscribable<ConnectionStatus>>,
    "restored" | "failure" | "renewal"
> = true;

declare const view: StatusView;

// @ts-expect-error the caller reads the reports and cannot write them: the view has no `set`
export const writeRestored = view.restored.set([]);
