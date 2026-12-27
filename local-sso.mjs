import { serveLocalModels } from './local-connect.mjs';
import { createLocalOwner } from './local-owner.mjs';

export function serveLocalSSO(env) {
  const owner = createLocalOwner({ sessions: '/stack-sessions', ownerFile: '/models-state/owner', issuer: env.MODELS_STACKHUB_ORIGIN });
  serveLocalModels(env, owner);
}
