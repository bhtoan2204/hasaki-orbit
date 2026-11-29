import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { config } from "../config.ts";

/**
 * platform-go (hasaki-orbit-worker) is a separate service with its own checkout, build and start: this server only
 * calls it at RETRIEVAL_SEMANTIC_URL with the shared RETRIEVAL_INTERNAL_TOKEN. While it is down, retrieval stays
 * lexical and what it serves (analytics, code intelligence, knowledge scans, production error scans) answers
 * "unavailable".
 */

/**
 * The directories platform-go may read below: this server's repositories, data directory and user skills. The
 * worker's PLATFORM_TRUSTED_ROOTS must list them (`npm run worker:env` prints the value).
 */
export function platformTrustedRoots() {
  return [
    config.reposRoot,
    config.dataDir,
    config.agentEnv.userSkillsDir ?? join(homedir(), ".claude", "skills"),
  ]
    .map((p) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    })
    .join(delimiter);
}
