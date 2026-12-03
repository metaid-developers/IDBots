import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PaneErrorBoundary from '../src/renderer/components/common/PaneErrorBoundary';
import { lazyWithRetry } from '../src/renderer/utils/lazyWithRetry';

test('PaneErrorBoundary renders children when no error is captured', () => {
  const html = renderToStaticMarkup(
    <PaneErrorBoundary resetKey="browser:metabotsView">
      <div data-testid="healthy-pane">Healthy</div>
    </PaneErrorBoundary>,
  );

  assert.match(html, /data-testid="healthy-pane"/);
  assert.doesNotMatch(html, /data-slot="pane-error-boundary"/);
});

test('PaneErrorBoundary captures an error, exposes retry/reload actions, and resets on retry or resetKey change', () => {
  const boundary = new PaneErrorBoundary({
    resetKey: 'browser:metabotsView',
    children: <div>Pane</div>,
  });

  const capturedState = PaneErrorBoundary.getDerivedStateFromError(
    new TypeError('Failed to fetch dynamically imported module: MetabotsView.tsx'),
  );
  boundary.state = { ...boundary.state, ...capturedState };

  const fallbackElement = boundary.render();
  const fallbackHtml = renderToStaticMarkup(fallbackElement as React.ReactElement);

  assert.match(fallbackHtml, /data-slot="pane-error-boundary"/);
  assert.match(fallbackHtml, /data-slot="pane-error-retry"/);
  assert.match(fallbackHtml, /data-slot="pane-error-reload"/);
  assert.match(fallbackHtml, /Failed to fetch dynamically imported module: MetabotsView\.tsx/);

  // Switching to a different rail pane clears the captured error automatically.
  const resetAfterNav = PaneErrorBoundary.getDerivedStateFromProps(
    { resetKey: 'browser:metaAppsView', children: <div>MetaApps</div> },
    boundary.state,
  );
  assert.deepEqual(resetAfterNav, {
    error: null,
    prevResetKey: 'browser:metaAppsView',
  });

  // Clicking Retry resets error state, bumps retryNonce, and triggers onRetry.
  let retried = 0;
  let reloaded = 0;
  const interactive = new PaneErrorBoundary({
    resetKey: 'browser:metabotsView',
    onRetry: () => {
      retried += 1;
    },
    onReload: () => {
      reloaded += 1;
    },
    children: <div>Pane</div>,
  });
  interactive.state = { ...interactive.state, ...capturedState };
  interactive.setState = (updater: any) => {
    const patch = typeof updater === 'function' ? updater(interactive.state, interactive.props) : updater;
    interactive.state = { ...interactive.state, ...patch };
  };

  (interactive as any).handleRetry();
  assert.equal(interactive.state.error, null);
  assert.equal(interactive.state.retryNonce, 1);
  assert.equal(retried, 1);

  (interactive as any).handleReload();
  assert.equal(reloaded, 1);
});

test('lazyWithRetry clears cached rejection on failure so retry re-invokes factory and forwards refs only when present', async () => {
  let attempts = 0;
  const Recovered: React.FC<{ label: string }> = ({ label }) => <div>{label}</div>;

  const Retryable = lazyWithRetry(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new TypeError('Failed to fetch dynamically imported module');
    }
    return { default: Recovered };
  });

  // First render creates a React.lazy element whose underlying loader rejects.
  const firstEl = (Retryable as any).render({ label: 'hello' }, null);
  assert.equal('ref' in firstEl.props, false, 'should not inject ref prop when ref is null');
  const firstLazyType = firstEl.type;
  assert.ok(typeof firstLazyType._init === 'function');

  let firstPending: Promise<unknown> | null = null;
  try {
    firstLazyType._init(firstLazyType._payload);
  } catch (thrown) {
    firstPending = thrown as Promise<unknown>;
  }
  assert.ok(firstPending instanceof Promise, 'first lazy init throws a pending promise');
  await assert.rejects(firstPending, /Failed to fetch dynamically imported module/);
  assert.equal(attempts, 1);

  // Second render after failure must create a NEW React.lazy wrapper and re-run factory().
  const secondEl = (Retryable as any).render({ label: 'recovered' }, { current: null });
  assert.equal(secondEl.ref !== null, true, 'should forward non-null refs');
  const secondLazyType = secondEl.type;
  assert.notEqual(secondLazyType, firstLazyType, 'cached rejected lazy wrapper must be cleared');

  let secondPending: Promise<unknown> | null = null;
  try {
    secondLazyType._init(secondLazyType._payload);
  } catch (thrown) {
    secondPending = thrown as Promise<unknown>;
  }
  assert.ok(secondPending instanceof Promise);
  await secondPending;
  const resolvedComponent = secondLazyType._init(secondLazyType._payload);
  assert.equal(resolvedComponent, Recovered);
  assert.equal(attempts, 2);
});
