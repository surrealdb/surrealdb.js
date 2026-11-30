/**
 * A moment as whole seconds and the nanoseconds after them. The seconds are rounded down, so the
 * nanoseconds are never negative: a second before 1970 still counts forwards to the next one.
 */

/** Nanoseconds in one second */
export const NANOS_PER_SECOND = 1_000_000_000n;

declare const subSecond: unique symbol;

/**
 * Nanoseconds within a second, from 0 to 999,999,999. Only `split` makes one, so a field of this
 * type cannot hold a negative or carried fraction.
 */
export type SubSecond = bigint & { readonly [subSecond]: true };

/**
 * Seconds and nanoseconds, carried and rounded down so that the nanoseconds lie in `[0, 1e9)`.
 *
 * @param seconds Whole seconds, of any sign
 * @param nanoseconds Nanoseconds to add to them, of any sign and size
 */
export function split(seconds: bigint, nanoseconds: bigint): readonly [bigint, SubSecond] {
    if (nanoseconds >= 0n && nanoseconds < NANOS_PER_SECOND) {
        // The boundary where a fraction is checked to lie in [0, 1e9)
        return [seconds, nanoseconds as SubSecond];
    }

    let carry = nanoseconds / NANOS_PER_SECOND;
    let rest = nanoseconds % NANOS_PER_SECOND;

    // Division rounds towards zero: move a negative remainder up into the second below
    if (rest < 0n) {
        carry -= 1n;
        rest += NANOS_PER_SECOND;
    }

    // The boundary where a fraction is checked to lie in [0, 1e9)
    return [seconds + carry, rest as SubSecond];
}

/** The longest duration the server holds: `u64::MAX` seconds and 999,999,999 nanoseconds */
export const MAX_DURATION_SECONDS = 2n ** 64n - 1n;

declare const unsignedSeconds: unique symbol;

/**
 * Whole seconds of a duration, from 0 to `u64::MAX`. Only `splitDuration` makes one, so a field
 * of this type cannot hold a negative duration or one the wire cannot carry.
 */
export type UnsignedSeconds = bigint & { readonly [unsignedSeconds]: true };

/**
 * Seconds and nanoseconds of a duration, carried as `split` carries them, or `undefined` when the
 * duration is negative or longer than the server holds.
 *
 * @param seconds Whole seconds, of any sign
 * @param nanoseconds Nanoseconds to add to them, of any sign and size
 */
export function splitDuration(
    seconds: bigint,
    nanoseconds: bigint,
): readonly [UnsignedSeconds, SubSecond] | undefined {
    const [whole, fraction] = split(seconds, nanoseconds);
    if (whole < 0n || whole > MAX_DURATION_SECONDS) return undefined;
    // The boundary where the seconds are checked to lie in [0, u64::MAX]
    return [whole as UnsignedSeconds, fraction];
}
