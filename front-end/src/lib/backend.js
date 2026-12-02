export async function fetchBackend(path, options = {}) {
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || process.env.BACKEND_URL;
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
    throw new Error(`Backend request failed (${res.status}): ${url}`);
  }

  return res.status === 204 ? null : res.json();
}
