/**
 * `npm run worker:env`: prints the environment hasaki-orbit-worker (platform-go) needs to serve this installation,
 * from this server's own configuration. It contains the database URL and the internal token: write it straight to
 * the worker's git-ignored .env (`npm run -s worker:env > ../hasaki-orbit-worker/.env`).
 */
import { config } from "../src/config.ts";
import { platformTrustedRoots } from "../src/retrieval/goService.ts";

const url = new URL(config.retrieval.semantic.url);
const lines = {
  DATABASE_URL: config.databaseUrl,
  RETRIEVAL_INTERNAL_TOKEN: config.retrieval.internalToken,
  PLATFORM_GO_ADDR: `${url.hostname}:${url.port || 80}`,
  // Production error scans reach the providers through this server's internal gateway.
  PROD_ERRORS_ENGINE: "go",
  PLATFORM_INTERNAL_URL: `http://127.0.0.1:${config.port}`,
  // Code search and knowledge scans read only below these.
  PLATFORM_TRUSTED_ROOTS: platformTrustedRoots(),
};
for (const [name, value] of Object.entries(lines)) console.log(`${name}='${value}'`);
