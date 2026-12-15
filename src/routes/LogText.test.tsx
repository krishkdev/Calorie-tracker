import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../db/db';
import { DEFAULT_SETTINGS } from '../db/defaults';
import { updateSettings } from '../db/repo';
import LogText from './LogText';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await db.settings.clear();
  // A placeholder key: fetch is mocked, nothing leaves the test.
  await updateSettings({ provider: { ...DEFAULT_SETTINGS.provider, apiKey: 'test-key' } });
  fetchMock = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<never>((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderLogText() {
  return render(
    <MemoryRouter initialEntries={['/log/text']}>
      <Routes>
        <Route path="/log/text" element={<LogText />} />
        <Route path="/entry/new" element={<p>Review screen</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('LogText', () => {
  it('cancels the estimate request when the screen unmounts', async () => {
    const view = renderLogText();
    // Wait for stored settings (with the key) to load before estimating.
    await waitFor(async () =>
      expect((await db.settings.get('app'))?.provider.apiKey).toBe('test-key'),
    );
    await userEvent.type(screen.getByLabelText('Food description'), 'an apple');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Estimate calories' })).toBeEnabled(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Estimate calories' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const signal = (fetchMock.mock.calls[0] as [string, RequestInit])[1].signal!;
    expect(signal.aborted).toBe(false);

    view.unmount();
    expect(signal.aborted).toBe(true);
  });
});
