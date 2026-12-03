// Candidate module: production Wrangler main remains src/worker.ts.
// Named entrypoint only; no public route, no new service or secret.
// Runtime type is supplied by workerd, not Node.js.
import { WorkerEntrypoint } from "cloudflare:workers";
import worker from "./worker.ts";
import { backupGrantObservation } from "./backupGrantObservation.ts";

export default worker;
export class BackupGrantObserver extends WorkerEntrypoint {
  async fetch(request) {
    // Deliberately false until the live authorizer consumes the registry.
    // No deploy-time flag can silently claim an active grant in this slice.
    return backupGrantObservation(request,this.env.DB,false);
  }
}
