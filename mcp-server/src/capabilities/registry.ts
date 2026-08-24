import type { CapabilityHealth } from "../../../packages/agent-wiki-contracts/dist/src/index.js";
import type { CapabilityDescriptor, CapabilityProbeContext, CapabilityRegistry } from "./types.js";

const PROBE_FAILURE_CHECK = Object.freeze({
  id: "probe",
  state: "fail" as const,
  summary: "Capability probe failed.",
  detail: "The capability probe raised an exception.",
});

function observedAt(): string {
  return new Date().toISOString();
}

export class CapabilityHealthRegistry implements CapabilityRegistry {
  private readonly descriptors: CapabilityDescriptor[] = [];

  register(descriptor: CapabilityDescriptor): void {
    if (this.descriptors.some((registered) => registered.id === descriptor.id)) {
      throw new Error(`Capability "${descriptor.id}" is already registered`);
    }
    this.descriptors.push(Object.freeze({ ...descriptor }));
  }

  list(): readonly CapabilityDescriptor[] {
    return Object.freeze([...this.descriptors]);
  }

  async health(context: CapabilityProbeContext): Promise<readonly CapabilityHealth[]> {
    const results = await Promise.all(this.descriptors.map(async (descriptor) => {
      try {
        const result = await descriptor.probe(context);
        return Object.freeze({
          ...result,
          id: descriptor.id,
          version: descriptor.version,
          displayName: descriptor.displayName,
          required: descriptor.required,
          observedAt: observedAt(),
        });
      } catch {
        return Object.freeze({
          id: descriptor.id,
          version: descriptor.version,
          state: "unavailable" as const,
          displayName: descriptor.displayName,
          summary: "Capability is unavailable because its health probe failed.",
          required: descriptor.required,
          checks: [PROBE_FAILURE_CHECK],
          observedAt: observedAt(),
        });
      }
    }));
    return Object.freeze(results);
  }
}

export function createCapabilityRegistry(descriptors: readonly CapabilityDescriptor[] = []): CapabilityRegistry {
  const registry = new CapabilityHealthRegistry();
  for (const descriptor of descriptors) registry.register(descriptor);
  return registry;
}
