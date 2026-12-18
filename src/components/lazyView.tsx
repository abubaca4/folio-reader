import { type ComponentChildren, type ComponentType, h } from 'preact';
import { useEffect, useState } from 'preact/hooks';

/**
 * Lightweight Preact dynamic-import wrapper so secondary views and modals split into
 * separate chunks without requiring `preact/compat` Suspense overhead.
 */
export function lazyView<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  fallback?: () => ComponentChildren
): ComponentType<P> {
  let cached: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const ensureLoaded = (): Promise<ComponentType<P>> => {
    if (cached) return Promise.resolve(cached);
    if (!pending) {
      pending = loader().then((Comp) => {
        cached = Comp;
        return Comp;
      });
    }
    return pending;
  };

  return function LazyViewWrapper(props: P) {
    const [Comp, setComp] = useState<ComponentType<P> | null>(() => cached);

    useEffect(() => {
      if (cached) {
        if (Comp !== cached) setComp(() => cached);
        return;
      }
      let active = true;
      void ensureLoaded().then((loaded) => {
        if (active) setComp(() => loaded);
      });
      return () => {
        active = false;
      };
    }, [Comp]);

    if (!Comp) {
      return fallback ? h('div', { class: 'lazy-view-fallback' }, fallback()) : null;
    }
    return h(Comp, props);
  };
}
