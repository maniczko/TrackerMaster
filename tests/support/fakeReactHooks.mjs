// A minimal, deterministic stand-in for React's useState/useEffect/useMemo, for running one hook in node without a DOM
// (tests/allClientsReportReads.test.mjs, tests/stableClockEntry.test.mjs). Same rules the hook relies on: an effect runs after the first render and
// again only when a dependency changes (Object.is), and the previous effect's cleanup runs before it and on unmount.
const runtime = { slots: [], cursor: 0, pending: [] };

export function useState(initial) {
  const index = runtime.cursor++;
  if (!(index in runtime.slots)) runtime.slots[index] = { value: typeof initial === 'function' ? initial() : initial };
  const slot = runtime.slots[index];
  const set = next => { slot.value = typeof next === 'function' ? next(slot.value) : next; };
  return [slot.value, set];
}

export function useEffect(effect, deps) {
  const index = runtime.cursor++;
  const slot = runtime.slots[index];
  const changed = !slot || !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((value, at) => !Object.is(value, slot.deps[at]));
  if (!slot) runtime.slots[index] = { deps, cleanup: undefined };
  if (changed) runtime.pending.push({ index, effect, deps });
}

/** Same rule as React: the factory runs on the first render and again only when a dependency changes (Object.is). */
export function useMemo(factory, deps) {
  const index = runtime.cursor++;
  const slot = runtime.slots[index];
  const changed = !slot || !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((value, at) => !Object.is(value, slot.deps[at]));
  if (changed) runtime.slots[index] = { deps, value: factory() };
  return runtime.slots[index].value;
}

/** Renders `component` once and runs the effects whose dependencies changed, like a commit. */
export function render(component) {
  runtime.cursor = 0;
  const result = component();
  for (const { index, effect, deps } of runtime.pending.splice(0)) {
    const slot = runtime.slots[index];
    if (typeof slot.cleanup === 'function') slot.cleanup();
    slot.deps = deps;
    slot.cleanup = effect();
  }
  return result;
}

export function unmount() {
  for (const slot of runtime.slots) if (slot && typeof slot.cleanup === 'function') slot.cleanup();
  runtime.slots = [];
  runtime.pending = [];
}

export default { useState, useEffect, useMemo };
