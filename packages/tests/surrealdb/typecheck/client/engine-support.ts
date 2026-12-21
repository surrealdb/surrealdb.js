/**
 * Type tests of what the core exports for a transport built outside it, as the embedded engines
 * are: the reader of a server's error and the gates of the version. Nothing here runs.
 *
 * An engine imports these by the package's name, so it reads an error into the core's own ten
 * classes and gates a feature as the core's transports do, from one copy of each.
 */

import {
    type ErrorSource,
    type isVersionSupported,
    type readServerError,
    type ServerFailure,
    type ServerFeature,
    versionSupports,
} from "@surrealdb/effect";
import type { Types } from "effect";

export const readsServerFailure: Types.Equals<
    typeof readServerError,
    (raw: unknown, source?: ErrorSource) => ServerFailure
> = true;
export const gatesByFeature: Types.Equals<
    typeof versionSupports,
    (version: string, feature: ServerFeature) => boolean
> = true;
export const checksRange: Types.Equals<
    typeof isVersionSupported,
    (version: string, since?: string, until?: string) => boolean
> = true;

// @ts-expect-error a feature the gates do not have is not a feature
export const unknownFeature = versionSupports("3.3.4", "time-travel");
