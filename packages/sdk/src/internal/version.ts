/**
 * The server versions this client supports, and the features that depend on the version.
 *
 * Ported unchanged from 2.2.2 (decision 8): `packages/sdk/src/utils/is-version-supported.ts` and
 * the gates of `packages/sdk/src/utils/features.ts`. Raising the floor is a maintainers' decision.
 */
import type { ServerFeature } from "../errors.ts";

/** The lowest supported version, included. */
export const MINIMUM_VERSION = "2.1.0";
/** The first version that is no longer supported. */
export const MAXIMUM_VERSION = "5.0.0";

/** A version as the server reports it, `surrealdb-` and all, read as its number. */
const numberOf = (version: string): string => version.replace(/^surrealdb-/, "").trim();

/**
 * True when `version` is at least `since` and below `until`. The comparison is the one 2.2.2 makes
 * (`is-version-supported.ts:12-26`): a numeric collation of the two texts.
 */
export const isVersionSupported = (
    version: string,
    since: string = MINIMUM_VERSION,
    until: string = MAXIMUM_VERSION,
): boolean => {
    const trimmed = numberOf(version);
    return (
        since.localeCompare(trimmed, undefined, { numeric: true }) <= 0 &&
        until.localeCompare(trimmed, undefined, { numeric: true }) === 1
    );
};

/** The range of versions in which a feature works. A missing end is the supported range's. */
interface Gate {
    readonly since?: string;
    readonly until?: string;
}

/**
 * The gate of each feature, as 2.2.2 sets it. The `satisfies` clause rejects the table unless it
 * has an entry for every feature in `serverFeatures`.
 */
const gates = Object.freeze({
    sessions: { since: "3.0.0" },
    api: { since: "3.0.0" },
    "refresh-tokens": { since: "3.0.0" },
    transactions: { since: "3.0.0" },
    "surreal-ml": { until: "4.0.0" },
    "query-streaming": { since: "3.3.0" },
    "sql-dialects": { since: "4.0.0" },
    "query-trace": { since: "4.0.0" },
    // An import's answer lists only the statements that failed (`engine/rpc.ts:49` of 2.2.2).
    "import-failures": { since: "3.1.0" },
} as const satisfies { readonly [Feature in ServerFeature]: Gate });

/** True when a server of this version can do this. */
export const supports = (version: string, feature: ServerFeature): boolean => {
    const gate: Gate = gates[feature];
    return isVersionSupported(version, gate.since, gate.until);
};
