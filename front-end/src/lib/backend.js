export function getApiUrl() {
  const raw = process.env.NEXT_PUBLIC_API_URL || process.env.BACKEND_URL || '';
  return raw.trim().replace(/\/+$/, '');
}

export async function fetchBackend(path, options = {}, baseUrl = '') {
  const apiUrl = (baseUrl || getApiUrl()).replace(/\/+$/, '');
  if (!apiUrl) {
    throw new Error('NEXT_PUBLIC_API_URL is not configured');
  }

  const url = `${apiUrl}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
    cache: 'no-store',
  });

  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data?.error || '';
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(detail || `Backend request failed (${res.status})`);
  }

  return res.status === 204 ? null : res.json();
}
