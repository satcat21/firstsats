import { bootstrapApplication } from '@angular/platform-browser';
import { NETWORKS, installExplorerGate, type NetworkPreset } from '@firstsats/core';
import { appConfig } from './app/app.config';
import { App } from './app/app';

/*
 * Before anything can fetch: every wallet pane, the SDK inside it and the chain
 * watcher all read the same public explorer, and together they burst past its
 * rate limit. See src/explorer-gate.ts for why that surfaces as a network error.
 */
installExplorerGate(
  Object.values(NETWORKS).flatMap((network: NetworkPreset) => [
    network.esploraUrl,
    ...(network.lookalikeChains ?? []).map((chain) => chain.esploraUrl),
  ])
);

bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
