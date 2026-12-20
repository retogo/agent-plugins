// Loads the adapter of one agent, so the others stay unloaded.
import type { AdapterModule, Agent } from '../contract.mts';

export function loadAdapter(agent: Agent): Promise<AdapterModule> {
  return import(`./${agent}.mts`);
}
