import type { CapabilityHealth } from "../../../packages/agent-wiki-contracts/dist/src/index.js";
import type { KnowledgeAdaptersRuntimeProfile } from "../adapters/settings-runtime.js";

export interface CapabilityProbeContext {
  runtimeProfile: KnowledgeAdaptersRuntimeProfile;
  environment: NodeJS.ProcessEnv;
  runtimeDirectory?: string;
}

export interface CapabilityDescriptor {
  id: string;
  version: string;
  displayName: string;
  required: boolean;
  probe: (context: CapabilityProbeContext) => Promise<CapabilityHealth>;
}

export interface CapabilityRegistry {
  register(descriptor: CapabilityDescriptor): void;
  list(): readonly CapabilityDescriptor[];
  health(context: CapabilityProbeContext): Promise<readonly CapabilityHealth[]>;
}
