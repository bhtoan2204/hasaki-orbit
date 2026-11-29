import { resolve } from "node:path";

/**
 * The checkout of hasaki-orbit-worker (the Go module: platform-go and the process launcher), next to this repository.
 * The server never builds or starts it. Read from here: the launcher that `make build` leaves in `bin/` (unless
 * PLATFORM_SUPERVISE_BIN names another), and, by the tests only, the HTTP contracts and a test build of platform-go.
 */
export const workerDir = resolve(import.meta.dirname, "../../../hasaki-orbit-worker");
