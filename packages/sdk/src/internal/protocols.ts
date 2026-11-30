/**
 * The WebSocket subprotocols and the order they are offered in, ported from 2.2.2
 * (`packages/sdk/src/engine/websocket.ts:168-198`, `packages/sdk/src/internal/cbor-format.ts:28-52`).
 *
 * The server picks the first entry of its own list (json, cbor.2, cbor, flatbuffers, shaped) that
 * the client offered, not the client's first choice. `shaped` comes last there, so it has to be
 * offered alone, and a server before 4.0, which does not know the name, fails that handshake.
 * Some WebSocket implementations (Bun 1.2's, for one) fail the handshake of a socket that offers
 * more than one subprotocol, so a socket that offered `cbor.2, cbor` and never opened is tried
 * again at once offering `cbor` alone.
 *
 * This is pure: the ladder is a value, and what one attempt learned is a new value. No Effect.
 */

/** The one list of subprotocols this client can speak. */
export const subprotocols = ["shaped", "cbor.2", "cbor"] as const;
export type Subprotocol = (typeof subprotocols)[number];

/** What one socket offers: one subprotocol or more, never none. */
export type Offer = readonly [Subprotocol, ...ReadonlyArray<Subprotocol>];

/** Which formats the connection has a codec for. Plain `cbor` is always there. */
export interface Formats {
    readonly cbor2: boolean;
    readonly shaped: boolean;
}

/**
 * What earlier attempts of this connection learned. Both facts are sticky for the life of the
 * connection, as in 2.2.2 (`websocket.ts:120-122`).
 */
export interface Ladder {
    /** A handshake offering `shaped` failed, so it is not offered again. */
    readonly shapedUnavailable: boolean;
    /** The implementation opened a socket offering `cbor` alone after `cbor.2, cbor` failed. */
    readonly cborOnly: boolean;
}

export const initialLadder: Ladder = Object.freeze({ shapedUnavailable: false, cborOnly: false });

const shapedAlone: Offer = Object.freeze(["shaped"] as const);
const cborAlone: Offer = Object.freeze(["cbor"] as const);
const cborLadder: Offer = Object.freeze(["cbor.2", "cbor"] as const);

/** True when two offers name the same subprotocols in the same order. */
const same = (left: Offer, right: Offer): boolean =>
    left.length === right.length && left.every((protocol, at) => protocol === right[at]);

/**
 * The offers of one connection attempt, in the order they are tried, each until one opens.
 *
 * - `shaped` alone, when there is a codec for it and no earlier handshake refused it
 *   (`websocket.ts:171-174`);
 * - then `cbor.2, cbor` when there is a `cbor.2` codec, or `cbor` (`websocket.ts:183-188`);
 * - then `cbor` alone, when the one before offered more than one (`websocket.ts:194-197`).
 */
export const offers = (formats: Formats, ladder: Ladder): ReadonlyArray<Offer> => {
    const tried: Array<Offer> = [];
    if (formats.shaped && !ladder.shapedUnavailable) tried.push(shapedAlone);
    const cbor = ladder.cborOnly || !formats.cbor2 ? cborAlone : cborLadder;
    tried.push(cbor);
    if (cbor.length > 1) tried.push(cborAlone);
    return tried;
};

/**
 * What an attempt teaches the ladder. `opened` is the offer that opened, or `undefined` when none
 * did. As in 2.2.2, an attempt in which `shaped` was offered and nothing opened marks `shaped`
 * unavailable even when the reason was that the server was down (`websocket.ts:178-180`), and
 * `cbor` alone is kept to once it opened after the ladder failed (`websocket.ts:196`).
 */
export const learn = (formats: Formats, ladder: Ladder, opened: Offer | undefined): Ladder => {
    const triedShaped = formats.shaped && !ladder.shapedUnavailable;
    const shapedOpened = opened !== undefined && same(opened, shapedAlone);
    const shapedUnavailable = ladder.shapedUnavailable || (triedShaped && !shapedOpened);
    const fellBack =
        opened !== undefined && same(opened, cborAlone) && formats.cbor2 && !ladder.cborOnly;
    const cborOnly = ladder.cborOnly || fellBack;
    return shapedUnavailable === ladder.shapedUnavailable && cborOnly === ladder.cborOnly
        ? ladder
        : Object.freeze({ shapedUnavailable, cborOnly });
};

/**
 * The subprotocol a socket settled on, read from what the implementation reports. Only one that
 * was offered counts. Anything else, the empty string among them, which an implementation reports
 * when the server named none, is read as plain `cbor`, as 2.2.2 reads it (`cbor-format.ts:88-93`).
 */
export const settled = (offer: Offer, reported: string): Subprotocol => {
    for (const protocol of offer) if (protocol === reported) return protocol;
    return "cbor";
};
