import { ApiResponse } from '@monolith/contracts';

class ApiClient {
  private baseUrl = '';
  private csrfToken: string | null = null;
  private csrfPromise: Promise<string | null> | null = null;

  private getAuthToken(): string | null {
    try {
      return localStorage.getItem('auth_token');
    } catch {
      return null;
    }
  }

  private getTenantId(): string | null {
    try {
      return localStorage.getItem('app_tenant_id') || localStorage.getItem('active_tenant_slug');
    } catch {
      return null;
    }
  }

  private getDeviceFingerprint(): string {
    try {
      let fgp = localStorage.getItem('app_device_fingerprint');
      if (!fgp) {
        const screenRes = typeof window !== 'undefined' && window.screen ? `${window.screen.width}x${window.screen.height}` : 'generic';
        fgp = `web-${screenRes}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 9)}`;
        localStorage.setItem('app_device_fingerprint', fgp);
      }
      return fgp;
    } catch {
      return 'web-client-ephemeral';
    }
  }

  private getCsrfFromCookie(): string | null {
    if (typeof document === 'undefined' || !document.cookie) return null;
    const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
    return match && match[1] ? decodeURIComponent(match[1]) : null;
  }

  async getCsrfToken(): Promise<string | null> {
    if (this.csrfToken) {
      return this.csrfToken;
    }
    const cookieToken = this.getCsrfFromCookie();
    if (cookieToken) {
      this.csrfToken = cookieToken;
      return cookieToken;
    }
    if (this.csrfPromise) {
      return this.csrfPromise;
    }
    this.csrfPromise = (async () => {
      try {
        const response = await fetch(`${this.baseUrl}/api/csrf-token`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json'
          }
        });
        if (response.ok) {
          const json = await response.json().catch(() => ({}));
          const token = json?.data?.csrfToken || json?.csrfToken;
          if (token) {
            this.csrfToken = token;
            return token;
          }
        }
      } catch {
        // Fallback or network error
      } finally {
        this.csrfPromise = null;
      }
      return null;
    })();
    return this.csrfPromise;
  }

  setCsrfToken(token: string | null): void {
    this.csrfToken = token;
  }

  async request<T>(endpoint: string, options: RequestInit = {}): Promise<ApiResponse<T>> {
    const token = this.getAuthToken();
    const tenantId = this.getTenantId();
    const deviceFingerprint = this.getDeviceFingerprint();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Request-Id': `web-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      'X-Device-Fingerprint': deviceFingerprint,
      ...(tenantId ? { 'X-Tenant-ID': tenantId } : {}),
      ...(options.headers as Record<string, string> || {})
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const method = (options.method || 'GET').toUpperCase();
    const isStateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

    if (isStateChanging && !headers['X-CSRF-Token'] && !headers['x-csrf-token']) {
      if (!endpoint.includes('/csrf-token')) {
        const csrf = await this.getCsrfToken();
        if (csrf) {
          headers['X-CSRF-Token'] = csrf;
        }
      }
    }

    try {
      const response = await fetch(`${this.baseUrl}${endpoint}`, {
        credentials: 'same-origin', // Supports httpOnly cookie session authentication alongside Bearer token
        ...options,
        headers
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        if (response.status === 401) {
          // Token expired or invalid
          localStorage.removeItem('auth_token');
          localStorage.removeItem('auth_user');
        }

        if (response.status === 403 && (data?.error?.code === 'FORBIDDEN' || String(data?.error?.message).toLowerCase().includes('csrf'))) {
          this.csrfToken = null;
        }

        return {
          success: false,
          error: data.error || {
            code: `HTTP_${response.status}`,
            message: data.message || `Request failed with status ${response.status}`,
            details: data.error?.details
          }
        };
      }

      return data;
    } catch (err) {
      return {
        success: false,
        error: {
          code: 'NETWORK_ERROR',
          message: err instanceof Error ? err.message : 'Network request failed'
        }
      };
    }
  }

  get<T>(endpoint: string): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { method: 'GET' });
  }

  post<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined
    });
  }

  put<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined
    });
  }

  patch<T>(endpoint: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, {
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined
    });
  }

  delete<T>(endpoint: string): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { method: 'DELETE' });
  }
}

export const apiClient = new ApiClient();
