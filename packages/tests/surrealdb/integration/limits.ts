/**
 * How long a test is given to start its server, shared by every place that starts one, so that a
 * set-up hook never gives up on a server before the server's own limit does.
 */

/** How long a server is given to answer once started: on a loaded machine it can take over 10 s. */
export const serverStartLimit = 30_000;

/** The limit of a set-up hook that starts a server: the server's limit, and time for the rest. */
export const startHookLimit = serverStartLimit + 10_000;
