import { fetchBackend } from '../lib/backend';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  let backendStatus = 'unknown';

  try {
    const health = await fetchBackend('/healthz');
    backendStatus = health?.status ?? 'ok';
  } catch (err) {
    backendStatus = `unreachable (${err.message})`;
  }

  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem' }}>
      <h1>Next.js Cloud Run Frontend</h1>
      <p>Backend status: {backendStatus}</p>
    </main>
  );
}

