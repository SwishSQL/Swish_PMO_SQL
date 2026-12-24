export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// The closure documents milestone is named by the system in English; in Arabic it reads in Arabic everywhere.
const CLOSURE_EN = 'Closure documents: closure report and signed sign-off checklist';
const CLOSURE_AR = 'مستندات الإغلاق: تقرير الإغلاق وقائمة التحقق الموقّعة';
const localize = (text: string) => (document.documentElement.lang === 'ar' && text.includes(CLOSURE_EN) ? text.split(CLOSURE_EN).join(CLOSURE_AR) : text);

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = localize(await res.text());
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('pmo:signed-out'));
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  }
  // Signing in again and a draft saving itself are not something the person saved: open forms keep what they know.
  if (method !== 'GET' && !url.startsWith('/api/auth/') && !url.startsWith('/api/project-drafts')) window.dispatchEvent(new Event('pmo:saved'));
  return data as T;
}

/**
 * A file the server builds (GET, or POST with a body). Errors become messages instead of
 * a browser error page; the name comes from the server's Content-Disposition.
 */
export async function download(url: string, body?: unknown): Promise<void> {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('pmo:signed-out'));
    const data = await res.json().catch(() => null);
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'export.xlsx';
  const href = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body),
  del: <T>(url: string) => request<T>('DELETE', url),
};
