import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiClient } from '../core/api/client';
import { setStoredAccessToken } from '../core/auth/tokenStorage';

describe('Frontend ApiClient CSRF Token Acquisition & Transmission', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    setStoredAccessToken(null);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setStoredAccessToken(null);
  });

  it('acquires and transmits X-CSRF-Token header on state-changing POST requests', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string, _init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('/csrf-token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { csrfToken: 'salt1234567890abcdef.hmacsignature12345678' }
          })
        };
      }
      return {
        ok: true,
        status: 201,
        json: async () => ({ success: true, data: { id: 'ord-1' } })
      };
    });
    global.fetch = mockFetch;

    const client = new ApiClient('http://localhost:4000/api');
    const result = await client.post('/orders', { item: 'Laptop', price: 1200 });

    expect(result.status).toBe(201);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Call 0 was GET /csrf-token
    expect(mockFetch.mock.calls[0]![0]).toContain('/csrf-token');

    // Call 1 was POST /orders
    const postHeaders = mockFetch.mock.calls[1]![1]?.headers as Record<string, string>;
    expect(postHeaders).toBeDefined();
    expect(postHeaders['X-CSRF-Token']).toBe('salt1234567890abcdef.hmacsignature12345678');
  });

  it('transmits cached CSRF token without redundant /csrf-token calls on subsequent mutations', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/csrf-token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { csrfToken: 'cached-token.signature' }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true })
      };
    });
    global.fetch = mockFetch;

    const client = new ApiClient('http://localhost:4000/api');
    await client.post('/items', { name: 'Item 1' });
    await client.put('/items/1', { name: 'Item 1 Updated' });
    await client.delete('/items/1');

    // 1 fetch for csrf-token, 3 for mutations = 4 total
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const putHeaders = mockFetch.mock.calls[2]![1]?.headers as Record<string, string>;
    expect(putHeaders['X-CSRF-Token']).toBe('cached-token.signature');

    const delHeaders = mockFetch.mock.calls[3]![1]?.headers as Record<string, string>;
    expect(delHeaders['X-CSRF-Token']).toBe('cached-token.signature');
  });

  it('does NOT transmit X-CSRF-Token on safe idempotent requests (GET)', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: [] })
    });
    global.fetch = mockFetch;

    const client = new ApiClient('http://localhost:4000/api');
    await client.get('/orders');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const getHeaders = mockFetch.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(getHeaders['X-CSRF-Token']).toBeUndefined();
  });

  it('preserves Bearer token Authorization while simultaneously attaching X-CSRF-Token on state-changing requests', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/csrf-token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { csrfToken: 'dual-auth-csrf-token.sig' }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true })
      };
    });
    global.fetch = mockFetch;

    const client = new ApiClient('http://localhost:4000/api');
    await client.post(
      '/orders',
      { item: 'Tablet' },
      { token: 'sample-bearer-token-xyz' }
    );

    const postHeaders = mockFetch.mock.calls[1]![1]?.headers as Record<string, string>;
    expect(postHeaders['Authorization']).toBe('Bearer sample-bearer-token-xyz');
    expect(postHeaders['X-CSRF-Token']).toBe('dual-auth-csrf-token.sig');
  });

  it('clears cached CSRF token when server responds with 403 CSRF error', async () => {
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/csrf-token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { csrfToken: 'stale-token.sig' }
          })
        };
      }
      return {
        ok: false,
        status: 403,
        json: async () => ({
          success: false,
          error: { code: 'FORBIDDEN', message: 'CSRF token missing or invalid' }
        })
      };
    });
    global.fetch = mockFetch;

    const client = new ApiClient('http://localhost:4000/api');
    // Pre-populate token
    await client.fetchCsrfToken();
    expect(client.getCsrfToken()).toBe('stale-token.sig');

    // Make request that fails with 403 CSRF error
    await expect(client.post('/orders', { item: 'Phone' })).rejects.toThrow();

    // Verify token was cleared from cache
    expect(client.getCsrfToken()).toBeNull();
  });

  it('reads csrf_token from document.cookie when available in browser context', async () => {
    const originalCookie = document.cookie;
    try {
      document.cookie = 'csrf_token=cookie-derived-token.sig; Path=/';
      const client = new ApiClient('http://localhost:4000/api');

      const token = await client.fetchCsrfToken();
      expect(token).toBe('cookie-derived-token.sig');
      expect(client.getCsrfToken()).toBe('cookie-derived-token.sig');
    } finally {
      document.cookie = originalCookie;
    }
  });

  it('supports explicit setCsrfToken and getCsrfToken mutation', () => {
    const client = new ApiClient('http://localhost:4000/api');
    expect(client.getCsrfToken()).toBeNull();

    client.setCsrfToken('manually-set-token');
    expect(client.getCsrfToken()).toBe('manually-set-token');

    client.setCsrfToken(null);
    expect(client.getCsrfToken()).toBeNull();
  });
});
