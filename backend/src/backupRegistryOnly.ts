// Candidate only, not the production Wrangler entrypoint.
// Reuse the existing REST handler; this isolated data-plane must receive
// distinct, independently approved physical bindings before any deployment.
// No shared legacy secret, fallback, media API, mutation endpoint or grant import.
import { backupRepositories } from "./backupRepositories.ts";
import { resolveCandidateGrant } from "./backupGrantResolver.ts";
import { equalSecrets, type DatabaseBinding, type BucketBinding } from "./worker.ts";
export interface IsolatedBackupEnv {
 BACKUP_REGISTRY:DatabaseBinding;
 BACKUP_BUCKET:BucketBinding;
}
export default {
 async fetch(request:Request,env:IsolatedBackupEnv):Promise<Response>{
  if(!env.BACKUP_REGISTRY||!env.BACKUP_BUCKET)return new Response(null,{status:503});
  const noLegacy="{}",none=new Set<string>();
  return backupRepositories(request,{
   DB:env.BACKUP_REGISTRY,MEDIA_BUCKET:env.BACKUP_BUCKET,BACKUP_REPOSITORIES_ENABLED:"true"
  },equalSecrets,(tenant,repository,now)=>resolveCandidateGrant(env.BACKUP_REGISTRY,noLegacy,none,{tenant,repository},now));
 }
};
