import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_MS, startAutoRefresh, type VisibilitySource } from '../auto-refresh';

class FakeDoc extends EventTarget implements VisibilitySource {
  visibilityState: 'visible' | 'hidden' = 'visible';
  set(state: 'visible' | 'hidden') {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('startAutoRefresh', () => {
  it('refreshes every 120 s while visible', () => {
    const doc = new FakeDoc();
    const refresh = vi.fn();
    const stop = startAutoRefresh(doc, refresh);
    expect(REFRESH_MS).toBe(120_000);
    vi.advanceTimersByTime(119_999);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(240_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
  });

  it('pauses while the tab is hidden and catches up once when it is shown again', () => {
    const doc = new FakeDoc();
    const refresh = vi.fn();
    const stop = startAutoRefresh(doc, refresh, REFRESH_MS, () => Date.now());
    doc.set('hidden');
    vi.advanceTimersByTime(10 * REFRESH_MS);
    expect(refresh).not.toHaveBeenCalled();
    doc.set('visible');
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it('does not refresh on a brief hide/show, and does not start while hidden', () => {
    const doc = new FakeDoc();
    doc.visibilityState = 'hidden';
    const refresh = vi.fn();
    const stop = startAutoRefresh(doc, refresh, REFRESH_MS, () => Date.now());
    vi.advanceTimersByTime(5 * REFRESH_MS);
    expect(refresh).not.toHaveBeenCalled();
    stop();

    const doc2 = new FakeDoc();
    const refresh2 = vi.fn();
    const stop2 = startAutoRefresh(doc2, refresh2, REFRESH_MS, () => Date.now());
    vi.advanceTimersByTime(10_000);
    doc2.set('hidden');
    doc2.set('visible');
    expect(refresh2).not.toHaveBeenCalled();
    stop2();
  });

  it('stops and unsubscribes on cleanup', () => {
    const doc = new FakeDoc();
    const remove = vi.spyOn(doc, 'removeEventListener');
    const refresh = vi.fn();
    startAutoRefresh(doc, refresh)();
    vi.advanceTimersByTime(5 * REFRESH_MS);
    doc.set('visible');
    expect(refresh).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });
});
