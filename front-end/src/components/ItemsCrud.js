'use client';

import { useState } from 'react';
import { fetchBackend } from '../lib/backend';

export default function ItemsCrud({ initialItems, initialHealth, initialError, apiUrl }) {
  const [items, setItems] = useState(initialItems);
  const [health, setHealth] = useState(initialHealth);
  const [error, setError] = useState(initialError);

  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editValue, setEditValue] = useState('');
  const [busyId, setBusyId] = useState(null);

  const refreshAll = async () => {
    setRefreshing(true);
    setError('');
    try {
      const [healthData, itemsData] = await Promise.all([
        fetchBackend('/healthz', {}, apiUrl),
        fetchBackend('/api/items', {}, apiUrl),
      ]);
      setHealth(healthData?.status === 'ok' ? 'connected' : 'unhealthy');
      setItems(Array.isArray(itemsData) ? itemsData : []);
    } catch (err) {
      setHealth('unreachable');
      setError(err.message || 'Failed to reach backend');
    } finally {
      setRefreshing(false);
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Name is required');
      return;
    }

    setCreating(true);
    setError('');
    try {
      const created = await fetchBackend(
        '/api/items',
        {
          method: 'POST',
          body: JSON.stringify({ name: trimmedName, value: value.trim() }),
        },
        apiUrl
      );
      setItems((prev) => [created, ...prev]);
      setName('');
      setValue('');
      setHealth('connected');
    } catch (err) {
      setError(err.message || 'Failed to create item');
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (item) => {
    setEditingId(item._id);
    setEditName(item.name || '');
    setEditValue(item.value || '');
    setError('');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
    setEditValue('');
  };

  const handleUpdate = async (id) => {
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setError('Name is required');
      return;
    }

    setBusyId(id);
    setError('');
    try {
      const updated = await fetchBackend(
        `/api/items/${id}`,
        {
          method: 'PUT',
          body: JSON.stringify({ name: trimmedName, value: editValue.trim() }),
        },
        apiUrl
      );
      setItems((prev) => prev.map((item) => (item._id === id ? updated : item)));
      cancelEdit();
    } catch (err) {
      setError(err.message || 'Failed to update item');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id) => {
    setBusyId(id);
    setError('');
    try {
      await fetchBackend(`/api/items/${id}`, { method: 'DELETE' }, apiUrl);
      setItems((prev) => prev.filter((item) => item._id !== id));
      if (editingId === id) cancelEdit();
    } catch (err) {
      setError(err.message || 'Failed to delete item');
    } finally {
      setBusyId(null);
    }
  };

  const isHealthy = health === 'connected';

  return (
    <main className="container">
      <header className="header">
        <div>
          <h1 className="title">Items Manager</h1>
          <p className="subtitle">API: {apiUrl || 'Not configured (NEXT_PUBLIC_API_URL)'}</p>
        </div>
        <span className={`badge ${isHealthy ? 'badge-ok' : 'badge-err'}`}>
          ● Backend: {health}
        </span>
      </header>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <section className="card">
        <form className="form-grid" onSubmit={handleCreate}>
          <div className="field">
            <label htmlFor="item-name">Name *</label>
            <input
              id="item-name"
              className="input"
              type="text"
              placeholder="e.g. Service Mode"
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={creating}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="item-value">Value</label>
            <input
              id="item-value"
              className="input"
              type="text"
              placeholder="e.g. Production Mumbai"
              maxLength={500}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={creating}
            />
          </div>
          <button className="btn btn-primary" type="submit" disabled={creating}>
            {creating ? 'Adding...' : 'Add Item'}
          </button>
        </form>
      </section>

      <section className="card">
        <div className="list-header">
          <h2 className="list-title">Saved Items ({items.length})</h2>
          <button
            className="btn btn-secondary btn-sm"
            type="button"
            onClick={refreshAll}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        {items.length === 0 ? (
          <div className="empty">No items yet. Add one above to test MongoDB persistence.</div>
        ) : (
          <div className="item-list">
            {items.map((item) => {
              const isEditing = editingId === item._id;
              const isBusy = busyId === item._id;

              return (
                <div className="item-row" key={item._id}>
                  {isEditing ? (
                    <div className="edit-grid">
                      <input
                        className="input"
                        type="text"
                        maxLength={120}
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        disabled={isBusy}
                        aria-label="Edit item name"
                      />
                      <input
                        className="input"
                        type="text"
                        maxLength={500}
                        placeholder="Value"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        disabled={isBusy}
                        aria-label="Edit item value"
                      />
                      <div className="item-actions">
                        <button
                          className="btn btn-primary btn-sm"
                          type="button"
                          onClick={() => handleUpdate(item._id)}
                          disabled={isBusy}
                        >
                          {isBusy ? 'Saving...' : 'Save'}
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          type="button"
                          onClick={cancelEdit}
                          disabled={isBusy}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="item-content">
                        <div className="item-name">{item.name}</div>
                        {item.value ? <div className="item-value">{item.value}</div> : null}
                        <div className="item-meta">
                          Updated: {new Date(item.updatedAt || item.createdAt).toLocaleString()}
                        </div>
                      </div>
                      <div className="item-actions">
                        <button
                          className="btn btn-secondary btn-sm"
                          type="button"
                          onClick={() => startEdit(item)}
                          disabled={isBusy}
                        >
                          Edit
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          type="button"
                          onClick={() => handleDelete(item._id)}
                          disabled={isBusy}
                        >
                          {isBusy ? 'Deleting...' : 'Delete'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}

