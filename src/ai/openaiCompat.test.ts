import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '../db/types';
import {
  errorDetail,
  OpenAICompatibleProvider,
  parseModelIds,
  suggestModels,
} from './openaiCompat';
import { getPreset } from './presets';
import { AIError } from './types';

const gemini: ProviderConfig = {
  kind: 'openai-compatible',
  preset: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  apiKey: 'AIza-test',
  model: 'gemini-3.8-flash',
  supportsVision: true,
  jsonMode: true,
};

const openai: ProviderConfig = {
  ...gemini,
  preset: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-6-luna',
};

const good = JSON.stringify({
  items: [
    {
      name: 'Egg',
      portion: '1',
      calories: 78,
      protein_g: 6,
      carbs_g: 1,
      fat_g: 5,
      confidence: 0.9,
    },
  ],
});

function reply(content: string, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function models(ids: string[], status = 200) {
  return new Response(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) }), {
    status,
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAICompatibleProvider.analyze', () => {
  it('redacts echoed credentials in provider errors', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Rejected ' + gemini.apiKey, { status: 401 }));
    const result = await new OpenAICompatibleProvider(gemini).testConnection();
    expect(JSON.stringify(result)).toContain('[redacted]');
    expect(JSON.stringify(result)).not.toContain(gemini.apiKey);
  });

  it('avoids sending previously cancelled requests', async () => {
    const provider = new OpenAICompatibleProvider(gemini);
    await expect(
      provider.analyze({ text: 'egg', units: 'metric' }, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a text request with bearer auth, json mode and Gemini reasoning settings', async () => {
    fetchMock.mockResolvedValueOnce(reply(good));
    const r = await new OpenAICompatibleProvider(gemini).analyze({
      text: '2 eggs',
      units: 'metric',
    });
    expect(r.items[0].name).toBe('Egg');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer AIza-test');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('gemini-3.8-flash');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.reasoning_effort).toBe('low');
    expect(body.max_tokens).toBeGreaterThanOrEqual(2048);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[1].content).toContain('2 eggs');
  });

  it('retries without the preset extras when the model rejects them with 400', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          { error: { message: 'Thinking level LOW is not supported for this model.' } },
        ]),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    fetchMock.mockResolvedValueOnce(reply(good));
    const r = await new OpenAICompatibleProvider(gemini).analyze({
      text: '2 eggs',
      units: 'metric',
    });
    expect(r.items[0].name).toBe('Egg');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    const second = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(first.reasoning_effort).toBe('low');
    expect(second.reasoning_effort).toBeUndefined();
    expect(second.response_format).toEqual({ type: 'json_object' });
    expect(second.messages).toEqual(first.messages);
  });

  it('still retries a transient failure on the fallback request', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ error: { message: 'Thinking level LOW is not supported.' } }]),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    fetchMock.mockResolvedValueOnce(reply(good));
    vi.useFakeTimers();
    try {
      const pending = new OpenAICompatibleProvider(gemini).analyze({
        text: '2 eggs',
        units: 'metric',
      });
      const assertion = expect(pending).resolves.toMatchObject({ items: [{ name: 'Egg' }] });
      await vi.advanceTimersByTimeAsync(2500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const third = JSON.parse((fetchMock.mock.calls[2] as [string, RequestInit])[1].body as string);
    expect(third.reasoning_effort).toBeUndefined();
  });

  it('surfaces a 400 that persists without the extras', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify([{ error: { message: 'Invalid request.' } }]), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    await expect(
      new OpenAICompatibleProvider(gemini).analyze({ text: '2 eggs', units: 'metric' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries an OpenAI 400 with reasoning-model parameters', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            message: "Unsupported parameter: 'max_tokens' is not supported with this model.",
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    fetchMock.mockResolvedValueOnce(reply(good));
    const r = await new OpenAICompatibleProvider(openai).analyze({
      text: '2 eggs',
      units: 'metric',
    });
    expect(r.items[0].name).toBe('Egg');
    const second = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(second.max_tokens).toBeUndefined();
    expect(second.temperature).toBeUndefined();
    expect(second.max_completion_tokens).toBeGreaterThanOrEqual(2048);
  });

  it('does not retry a 400 about JSON mode', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'response_format is not supported' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      new OpenAICompatibleProvider(openai).analyze({ text: '2 eggs', units: 'metric' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses to start when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      new OpenAICompatibleProvider(gemini).analyze(
        { text: 'x', units: 'metric' },
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps HTML error pages out of the message', () => {
    expect(
      errorDetail('<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head></html>'),
    ).toBe('502 Bad Gateway');
    expect(errorDetail('<html><body>oops</body></html>')).toBe('');
  });

  it('suggests chat models with the preset favourites first', () => {
    const ids = [
      'gemini-2.5-flash-preview-tts',
      'gemini-embedding-001',
      'gemini-3.8-flash',
      'gemini-2.5-pro',
      'gemini-3.5-flash-lite',
      'imagen-4',
    ];
    expect(suggestModels(ids, getPreset('gemini'))).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-2.5-pro',
    ]);
  });

  it('omits json mode when disabled, skips reasoning for OpenAI, and sends image parts', async () => {
    fetchMock.mockResolvedValueOnce(reply(good));
    await new OpenAICompatibleProvider({ ...openai, jsonMode: false }).analyze({
      image: { dataUrl: 'data:image/jpeg;base64,AAAA', mime: 'image/jpeg' },
      text: 'lunch',
      units: 'metric',
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.response_format).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    const parts = body.messages[1].content;
    expect(parts[0].type).toBe('text');
    expect(parts[1].image_url.url).toBe('data:image/jpeg;base64,AAAA');
  });

  it('refuses images for text-only models without calling the network', async () => {
    const p = new OpenAICompatibleProvider({ ...gemini, supportsVision: false });
    await expect(
      p.analyze({
        image: { dataUrl: 'data:image/jpeg;base64,AAAA', mime: 'image/jpeg' },
        units: 'metric',
      }),
    ).rejects.toMatchObject({ code: 'no_vision' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires an api key unless a proxy is set', async () => {
    await expect(
      new OpenAICompatibleProvider({ ...gemini, apiKey: '' }).analyze({
        text: 'x',
        units: 'metric',
      }),
    ).rejects.toMatchObject({ code: 'no_api_key' });
    fetchMock.mockResolvedValueOnce(reply(good));
    await new OpenAICompatibleProvider({
      ...gemini,
      apiKey: '',
      proxyUrl: 'https://proxy.example/v1/',
    }).analyze({
      text: 'x',
      units: 'metric',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://proxy.example/v1/chat/completions');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Target-Base-Url']).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );
    expect(headers.Authorization).toBeUndefined();
  });

  it('maps 401, 429 and Google-style array errors', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"error":{"message":"bad key"}}', { status: 401 }),
    );
    const p = new OpenAICompatibleProvider(gemini);
    await expect(p.analyze({ text: 'x', units: 'metric' })).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });

    // 429 is retried once, so mock both attempts.
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    vi.useFakeTimers();
    try {
      const pending = p.analyze({ text: 'x', units: 'metric' });
      const assertion = expect(pending).rejects.toMatchObject({ code: 'rate_limited' });
      await vi.advanceTimersByTimeAsync(2500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }

    fetchMock.mockResolvedValueOnce(
      new Response(
        '[{"error":{"code":400,"message":"Please pass a valid API key","status":"INVALID_ARGUMENT"}}]',
        { status: 400 },
      ),
    );
    await expect(p.analyze({ text: 'x', units: 'metric' })).rejects.toMatchObject({
      code: 'unauthorized',
      message: expect.stringContaining('Please pass a valid API key'),
    });
  });

  it('retries once on 503 then succeeds, and reports overload if it persists', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(
        new Response('[{"error":{"message":"overloaded"}}]', { status: 503 }),
      );
      fetchMock.mockResolvedValueOnce(reply(good));
      const p = new OpenAICompatibleProvider(gemini);
      const pending = p.analyze({ text: 'x', units: 'metric' });
      await vi.advanceTimersByTimeAsync(2500);
      const r = await pending;
      expect(r.items).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      fetchMock.mockReset();
      fetchMock.mockImplementation(() => Promise.resolve(new Response('{}', { status: 503 })));
      const failing = p.analyze({ text: 'x', units: 'metric' });
      const assertion = expect(failing).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('overloaded'),
      });
      await vi.advanceTimersByTimeAsync(2500);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps fetch failures to network_or_cors', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(
      new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' }),
    ).rejects.toMatchObject({
      code: 'network_or_cors',
    });
  });

  it('retries once when the first reply is not JSON, then gives up', async () => {
    fetchMock.mockResolvedValueOnce(reply('Sure, here is my estimate in prose.'));
    fetchMock.mockResolvedValueOnce(reply(good));
    const p = new OpenAICompatibleProvider(gemini);
    const r = await p.analyze({ text: 'eggs', units: 'metric' });
    expect(r.items).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(init.body as string).messages).toHaveLength(4);

    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(reply('still prose')));
    await expect(p.analyze({ text: 'eggs', units: 'metric' })).rejects.toBeInstanceOf(AIError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('OpenAICompatibleProvider.testConnection', () => {
  it('lists models with GET and confirms the chosen model (Gemini "models/" prefix)', async () => {
    fetchMock.mockResolvedValueOnce(
      models(['models/gemini-3.8-flash', 'models/gemini-3.5-flash-lite']),
    );
    const r = await new OpenAICompatibleProvider(gemini).testConnection();
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/gemini-3.8-flash is available/);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('falls back to a generation ping when the model list is empty or not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>proxy</html>', { status: 200 }));
    fetchMock.mockResolvedValueOnce(reply('OK'));
    const r = await new OpenAICompatibleProvider(gemini).testConnection();
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/replied: "OK"/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1] as [string])[0]).toMatch(/chat\/completions$/);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(models([]));
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"message":"nope"}}', { status: 401 }));
    const bad = await new OpenAICompatibleProvider(gemini).testConnection();
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/rejected the API key/);
  });

  it('flags a model that the key cannot see and suggests alternatives', async () => {
    fetchMock.mockResolvedValueOnce(
      models(['models/gemini-3.5-flash-lite', 'models/embedding-001']),
    );
    const r = await new OpenAICompatibleProvider(gemini).testConnection();
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/not in its model list/);
    expect(r.message).toContain('gemini-3.5-flash-lite');
    expect(r.message).not.toContain('embedding-001');
  });

  it('reports a bad key and a missing key', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"error":{"message":"invalid"}}', { status: 401 }),
    );
    const bad = await new OpenAICompatibleProvider(openai).testConnection();
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/rejected the API key/);
    const none = await new OpenAICompatibleProvider({ ...openai, apiKey: '' }).testConnection();
    expect(none.ok).toBe(false);
    expect(none.message).toMatch(/Add your API key/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('helpers', () => {
  it('parses model ids and error bodies from both providers', () => {
    expect(parseModelIds('{"data":[{"id":"models/gemini-x"},{"id":"gpt-y"},{}]}')).toEqual([
      'gemini-x',
      'gpt-y',
    ]);
    expect(parseModelIds('nope')).toEqual([]);
    expect(errorDetail('{"error":{"message":"a"}}')).toBe('a');
    expect(errorDetail('{"error":"b"}')).toBe('b');
    expect(errorDetail('[{"error":{"message":"c"}}]')).toBe('c');
    expect(errorDetail('plain text')).toBe('plain text');
  });
});

describe('OpenAICompatibleProvider.diagnose', () => {
  it('runs each probe with its own timing and keeps going after a failure', async () => {
    fetchMock.mockResolvedValueOnce(models(['models/gemini-3.8-flash']));
    fetchMock.mockResolvedValueOnce(reply('OK'));
    fetchMock.mockResolvedValueOnce(
      new Response('[{"error":{"message":"overloaded"}}]', { status: 503 }),
    );
    fetchMock.mockResolvedValueOnce(reply('{"ok":true}'));
    fetchMock.mockResolvedValueOnce(reply('{"ok":true}'));
    const r = await new OpenAICompatibleProvider(gemini).diagnose();
    expect(r.map((p) => [p.label, p.ok])).toEqual([
      ['List models', true],
      ['Bare reply (no options)', true],
      ['Reply with reasoning setting', false],
      ['Reply with JSON mode', true],
      ['Reply with all app options', true],
    ]);
    expect(r[0].detail).toMatch(/includes yours/);
    expect(r[2].detail).toMatch(/overloaded/);
    const bare = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(bare.reasoning_effort).toBeUndefined();
    expect(bare.response_format).toBeUndefined();
    const full = JSON.parse((fetchMock.mock.calls[4] as [string, RequestInit])[1].body as string);
    expect(full.reasoning_effort).toBe('low');
    expect(full.response_format).toEqual({ type: 'json_object' });
  });

  it('counts an empty reply as a failure', async () => {
    fetchMock.mockResolvedValueOnce(models(['models/gemini-3.8-flash']));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    fetchMock.mockImplementation(async () => reply('{"ok":true}'));
    const r = await new OpenAICompatibleProvider(gemini).diagnose();
    expect(r[1].ok).toBe(false);
    expect(r[1].detail).toMatch(/no text/);
    expect(r[1].detail).toMatch(/length/);
    expect(r.slice(2).every((p) => p.ok)).toBe(true);
  });
});

/** Rejects like a real fetch body or request when its signal aborts, and never settles otherwise. */
function untilAborted(init: RequestInit | undefined): Promise<never> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('The operation was aborted.', 'AbortError')),
    );
  });
}

/** Headers arrive at once, the body never does. */
function stalledBody(init: RequestInit | undefined): Response {
  return { status: 200, ok: true, text: () => untilAborted(init) } as unknown as Response;
}

describe('OpenAICompatibleProvider timeouts and cancellation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times out when the provider never answers', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => untilAborted(init));
    const pending = new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' });
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'timeout',
      message: expect.stringContaining('45 seconds'),
    });
    await vi.advanceTimersByTimeAsync(45_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('times out when headers arrive but the body stalls', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => stalledBody(init));
    const pending = new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(45_000);
    await assertion;
  });

  it('cancels a stalled body read when the user cancels', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => stalledBody(init));
    const ac = new AbortController();
    const pending = new OpenAICompatibleProvider(gemini).analyze(
      { text: 'x', units: 'metric' },
      { signal: ac.signal },
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  it('reports a cancel during an in-flight request as aborted, not as a timeout or network error', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => untilAborted(init));
    const ac = new AbortController();
    const pending = new OpenAICompatibleProvider(gemini).analyze(
      { text: 'x', units: 'metric' },
      { signal: ac.signal },
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  it('stops waiting to retry a 503 as soon as the user cancels', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(new Response('{}', { status: 503 }));
    const ac = new AbortController();
    const pending = new OpenAICompatibleProvider(gemini).analyze(
      { text: 'x', units: 'metric' },
      { signal: ac.signal },
    );
    const assertion = expect(pending).rejects.toMatchObject({ code: 'aborted' });
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    // No timers advanced past the 2 s retry delay: the cancel must settle on its own.
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('times out the connection test after 20 seconds', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => untilAborted(init));
    const pending = new OpenAICompatibleProvider(gemini).testConnection();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining('20 seconds'),
    });
  });
});

describe('OpenAICompatibleProvider error mapping', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maps an unexpected 500 to a generic http error with the provider detail', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Internal failure' } }), { status: 500 }),
    );
    const err = await new OpenAICompatibleProvider(openai)
      .analyze({ text: 'x', units: 'metric' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AIError);
    expect(err).toMatchObject({ code: 'http', status: 500 });
    expect((err as AIError).message).toMatch(/OpenAI returned an error \(500\)\. Internal failure/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 500 is not retried
  });

  it('names the model and base URL on 404', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    await expect(
      new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' }),
    ).rejects.toMatchObject({
      code: 'http',
      status: 404,
      message: expect.stringContaining('"gemini-3.8-flash"'),
    });
  });

  it('reports a 200 whose body is not JSON without parsing it as an estimate', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>proxy login</html>', { status: 200 }));
    await expect(
      new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' }),
    ).rejects.toMatchObject({ code: 'http', message: expect.stringContaining('not JSON') });
  });

  it('maps an empty model reply to the empty code', async () => {
    fetchMock.mockResolvedValueOnce(reply(''));
    await expect(
      new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' }),
    ).rejects.toMatchObject({ code: 'empty' });
  });

  it('redacts an echoed key from rate-limit messages and from diagnostics', async () => {
    vi.useFakeTimers();
    const echo = () =>
      new Response(JSON.stringify({ error: { message: `quota for ${openai.apiKey} used` } }), {
        status: 429,
      });
    fetchMock.mockImplementation(async () => echo());
    const p = new OpenAICompatibleProvider(openai);
    const pending = p.analyze({ text: 'x', units: 'metric' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2500);
    const err = (await pending) as AIError;
    expect(err.code).toBe('rate_limited');
    expect(`${err.message} ${err.raw}`).not.toContain(openai.apiKey);
    expect(err.message).toContain('[redacted]');
    vi.useRealTimers();

    const probes = await p.diagnose();
    expect(probes.every((r) => !r.ok)).toBe(true);
    expect(JSON.stringify(probes)).not.toContain(openai.apiKey);
  });

  it('redacts the key even when the user saved it with surrounding spaces', async () => {
    const spaced = { ...openai, apiKey: '  sk-spaced-secret  ' };
    fetchMock.mockResolvedValueOnce(new Response('bad key sk-spaced-secret', { status: 401 }));
    const r = await new OpenAICompatibleProvider(spaced).testConnection();
    expect(r.ok).toBe(false);
    expect(r.message).not.toContain('sk-spaced-secret');
    // The Authorization header carries the trimmed key, never the padding.
    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-spaced-secret');
  });

  it('sends requests only to the configured provider, or the proxy with the target header', async () => {
    fetchMock.mockImplementation(async () => reply(good));
    await new OpenAICompatibleProvider(gemini).analyze({ text: 'x', units: 'metric' });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    await new OpenAICompatibleProvider({
      ...gemini,
      proxyUrl: 'https://relay.example/v1/',
    }).analyze({ text: 'x', units: 'metric' });
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://relay.example/v1/chat/completions');
    expect((init.headers as Record<string, string>)['X-Target-Base-Url']).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );
  });
});
