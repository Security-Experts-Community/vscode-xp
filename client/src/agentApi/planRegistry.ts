import { Guid } from 'guid-typescript';

import { AgentError } from './contracts';
import { OperationCoordinator } from './operationCoordinator';

/**
 * Server-owned preview plans.
 *
 * A JSON plan round-tripped by a client is never a write authorization: the
 * prepared state of batch expectation updates (and other writers) lives in
 * WeakMaps keyed by the original plan object. Only the original in-memory
 * object works, so the registry hands out opaque plan ids and keeps the
 * objects itself. Plans are fenced by coordinator generation and expire.
 */
export class PlanRegistry {
  private readonly plans = new Map<string, RegisteredPlan>();
  private readonly maxPlans: number;
  private readonly ttlMs: number;
  private disposed = false;
  private readonly busy = new Set<RegisteredPlan>();
  private readonly retired = new Set<RegisteredPlan>();

  constructor(
    private readonly coordinator: OperationCoordinator,
    options?: { maxPlans?: number; ttlMs?: number }
  ) {
    this.maxPlans = options?.maxPlans ?? 50;
    this.ttlMs = options?.ttlMs ?? 30 * 60 * 1000;
  }

  /** Registers the original plan object; returns an opaque planId. */
  public register(plan: object, metadata: { kind: string; rootId: string; description?: string }): string {
    this.coordinator.assertAcceptingRequests();
    if (this.disposed) {
      throw new AgentError('CAPABILITY_NOT_READY', 'The agent API is shutting down.');
    }
    const planId = `plan-${Guid.create().toString()}`;
    this.plans.set(planId, {
      planId,
      plan,
      kind: metadata.kind,
      rootId: metadata.rootId,
      description: metadata.description,
      generation: this.coordinator.currentGeneration(),
      createdAt: Date.now()
    });
    this.trim();
    return planId;
  }

  /**
   * Resolves a planId back to the original object, enforcing root, generation
   * and TTL fences. A reconfigured or expired plan is STALE_PLAN, never a
   * silent write on top of a world that changed.
   */
  public resolve<T>(planId: string, expected: { rootId?: string; kind?: string }): RegisteredPlan & { plan: T } {
    const registered = this.plans.get(planId);
    if (!registered) {
      throw new AgentError('STALE_PLAN', `Unknown or expired plan: ${planId}`);
    }
    if (Date.now() - registered.createdAt > this.ttlMs) {
      this.drop(planId);
      throw new AgentError('STALE_PLAN', `Plan expired: ${planId}`);
    }
    if (registered.generation !== this.coordinator.currentGeneration()) {
      this.drop(planId);
      throw new AgentError('STALE_PLAN', `The runtime was reconfigured after this plan was built (${this.coordinator.invalidationReason() ?? 'unknown reason'}).`);
    }
    if (expected.rootId !== undefined && expected.rootId !== registered.rootId) {
      throw new AgentError('STALE_PLAN', 'Plan belongs to a different knowledgebase root.');
    }
    if (expected.kind !== undefined && expected.kind !== registered.kind) {
      throw new AgentError('STALE_PLAN', `Plan kind mismatch: expected ${expected.kind}, got ${registered.kind}.`);
    }
    return registered as RegisteredPlan & { plan: T };
  }

  /** Drops one plan (after a successful apply). */
  public consume(planId: string): void {
    this.drop(planId);
  }

  /** Pin scratch state until the writer settles; a preview cannot be applied twice concurrently. */
  public acquire<T>(planId: string, expected: {rootId?: string; kind?: string}): RegisteredPlan & {plan: T; release(): void} {
    const registered = this.resolve<T>(planId, expected);
    if (this.busy.has(registered)) throw new AgentError('WRITE_BUSY', 'This preview is already being applied.');
    this.busy.add(registered);
    let released = false;
    return {...registered, release: () => {
      if (released) return;
      released = true;
      this.busy.delete(registered);
      if (this.retired.delete(registered)) this.cleanup(registered);
    }};
  }

  public invalidateAll(): void {
    for (const planId of [...this.plans.keys()]) {
      this.drop(planId);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.invalidateAll();
  }

  /** A plan carrying scratch state may expose dispose() for cleanup. */
  private drop(planId: string): void {
    const registered = this.plans.get(planId);
    this.plans.delete(planId);
    if (!registered) return;
    if (this.busy.has(registered)) this.retired.add(registered);
    else this.cleanup(registered);
  }

  private cleanup(registered: RegisteredPlan): void {
    if (typeof (registered.plan as { dispose?: unknown }).dispose === 'function') {
      try {
        void Promise.resolve((registered.plan as { dispose: () => void | Promise<void> }).dispose()).catch(() => undefined);
      } catch {
        // Cleanup must never break plan lifecycle.
      }
    }
  }

  private trim(): void {
    while (this.plans.size > this.maxPlans) {
      const oldest = [...this.plans.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) {
        return;
      }
      this.drop(oldest.planId);
    }
  }
}

export interface RegisteredPlan {
  planId: string;
  plan: object;
  kind: string;
  rootId: string;
  description?: string;
  generation: number;
  createdAt: number;
}
