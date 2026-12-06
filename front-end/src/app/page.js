import ItemsCrud from '../components/ItemsCrud';
import { fetchBackend, getApiUrl } from '../lib/backend';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const apiUrl = getApiUrl();
  let initialHealth = 'unreachable';
  let initialItems = [];
  let initialError = '';

  if (!apiUrl) {
    initialError = 'NEXT_PUBLIC_API_URL is not configured';
  } else {
    const [healthRes, itemsRes] = await Promise.allSettled([
      fetchBackend('/healthz', {}, apiUrl),
      fetchBackend('/api/items', {}, apiUrl),
    ]);

    if (healthRes.status === 'fulfilled' && healthRes.value?.status === 'ok') {
      initialHealth = 'connected';
    } else if (healthRes.status === 'rejected') {
      initialError = healthRes.reason?.message || 'Unable to reach backend';
    }

    if (itemsRes.status === 'fulfilled' && Array.isArray(itemsRes.value)) {
      initialItems = itemsRes.value;
    } else if (itemsRes.status === 'rejected' && !initialError) {
      initialError = itemsRes.reason?.message || 'Unable to load items';
    }
  }

  return (
    <ItemsCrud
      initialItems={initialItems}
      initialHealth={initialHealth}
      initialError={initialError}
      apiUrl={apiUrl}
    />
  );
}
