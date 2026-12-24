/**
 * Type tests of the parts of a datetime and a duration (decision 26). Nothing here runs.
 *
 * A `DateTime` keeps its nanoseconds in a field of type `SubSecond`, which only `split` makes.
 * So a constructor cannot store a fraction that was not carried into `[0, 1e9)`, which is how
 * 2.x stored -500,000,000 for half a second before 1970. A `Duration` keeps its seconds in a
 * field of type `UnsignedSeconds`, which only `splitDuration` makes, and it refuses a negative
 * duration, which 2.x stored and then rendered and encoded as zero.
 */
import {
    type SubSecond,
    split,
    splitDuration,
    type UnsignedSeconds,
} from "../../../../sqon/src/internal/epoch.ts";

declare const fromTheWire: bigint;

// ---- What is allowed.

export const carried: readonly [bigint, SubSecond] = split(-1n, -500_000_000n);
export const read: bigint = carried[1];

// ---- A fraction is made only by carrying it.

// @ts-expect-error a plain bigint has not been carried into [0, 1e9)
export const literal: SubSecond = -500_000_000n;

// @ts-expect-error a number read from the wire has not been carried either
export const unchecked: SubSecond = fromTheWire;

// @ts-expect-error the seconds of a split are not a fraction
export const swapped: SubSecond = split(0n, fromTheWire)[0];

// ---- The seconds of a duration are made only by checking them.

export const checked: readonly [UnsignedSeconds, SubSecond] | undefined = splitDuration(-5n, 0n);

// @ts-expect-error a plain bigint has not been checked to be unsigned and within u64
export const negativeSeconds: UnsignedSeconds = -5n;

// @ts-expect-error a checked duration may be absent: the check refuses a negative one
export const assumed: readonly [UnsignedSeconds, SubSecond] = splitDuration(fromTheWire, 0n);

// @ts-expect-error the seconds of a datetime may be negative, so they are not a duration's
export const datetimeSeconds: UnsignedSeconds = split(fromTheWire, 0n)[0];
