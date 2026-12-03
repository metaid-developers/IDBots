import React from 'react';

type LazyComponentModule<T extends React.ComponentType<any>> = {
  default: T;
};

/**
 * Wrap a dynamic component loader so that a rejected import (for example a
 * transient dev-server hiccup or network change) clears React.lazy's cached
 * rejection before re-throwing. A subsequent Retry in an ErrorBoundary or
 * re-navigation then invokes `factory()` again instead of replaying the stale
 * rejected promise forever.
 */
export function lazyWithRetry<T extends React.ComponentType<any>>(
  factory: () => Promise<LazyComponentModule<T>>,
) {
  let cachedLazy: React.LazyExoticComponent<T> | null = null;

  const getLazyComponent = (): React.LazyExoticComponent<T> => {
    if (!cachedLazy) {
      cachedLazy = React.lazy(() =>
        factory().catch((error) => {
          cachedLazy = null;
          throw error;
        }),
      );
    }
    return cachedLazy;
  };

  const RetryableLazy = React.forwardRef<
    React.ComponentRef<T>,
    React.ComponentPropsWithoutRef<T>
  >((props, ref) => {
    const LazyComponent = getLazyComponent() as React.ComponentType<any>;
    return React.createElement(LazyComponent, ref !== null ? { ...props, ref } : props);
  });

  RetryableLazy.displayName = 'LazyWithRetry';
  return RetryableLazy;
}
