import { useEffect, useState } from 'react';
import { useAuth } from '../AuthContext';
import { getProviderDescriptors, type ProviderDescriptor } from '../api';

// Module-level cache so every page shares a single descriptors fetch.
let cache: ProviderDescriptor[] | null = null;
let inflight: Promise<ProviderDescriptor[] | null> | null = null;

function loadDescriptors(): Promise<ProviderDescriptor[] | null> {
  if (!inflight) {
    // Promise.resolve().then wraps the call so a synchronous throw (e.g. an unmocked
    // getProviderDescriptors in a test) becomes a caught rejection, never an unhandled one.
    inflight = Promise.resolve()
      .then(() => getProviderDescriptors())
      .then((ds: ProviderDescriptor[]) => (cache = ds))
      .catch(() => null);
  }
  return inflight;
}

/**
 * The service provider descriptors, shared by every page. Undefined until loaded,
 * when the load fails, or without connections:read (the endpoint would answer 403).
 */
export function useProviderDescriptors(): ProviderDescriptor[] | undefined {
  const { can } = useAuth();
  const allowed = can('connections:read');
  const [descriptors, setDescriptors] = useState<ProviderDescriptor[] | undefined>(allowed ? cache ?? undefined : undefined);
  useEffect(() => {
    if (!allowed) return;
    let alive = true;
    void loadDescriptors().then((ds) => { if (alive && ds) setDescriptors(ds); });
    return () => { alive = false; };
  }, [allowed]);
  return descriptors;
}

/**
 * Returns `labelFor(providerId)` mapping a raw provider id to its human display
 * label (e.g. 'anthropic' -> 'Anthropic'), falling back to the id until loaded
 * or when unknown. Source of truth is the service provider descriptors.
 */
export function useProviderLabels(): (id: string) => string {
  const descriptors = useProviderDescriptors();
  return (id: string) => descriptors?.find((d) => d.id === id)?.label ?? id;
}
