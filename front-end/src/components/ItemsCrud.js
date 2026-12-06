'use client';

import { useEffect, useRef, useState } from 'react';
import { fetchBackend } from '../lib/backend';

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function validateImageFile(file) {
  if (!ALLOWED_TYPES.has(file.type)) {
    return 'Only JPEG, PNG, WebP, and GIF images are allowed';
  }
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    return 'Image size must be 5 MB or smaller';
  }
  return '';
}

async function uploadImageFile(file, apiUrl) {
  const { uploadUrl, objectKey, requiredHeaders } = await fetchBackend(
    '/api/uploads/sign',
    {
      method: 'POST',
      body: JSON.stringify({ contentType: file.type, size: file.size }),
    },
    apiUrl
  );

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: requiredHeaders,
    body: file,
  });

  if (!putRes.ok) {
    throw new Error(`Cloud Storage upload failed (${putRes.status})`);
  }

  return objectKey;
}

export default function ItemsCrud({ initialItems, initialHealth, initialError, apiUrl }) {
  const [items, setItems] = useState(initialItems);
  const [health, setHealth] = useState(initialHealth);
  const [error, setError] = useState(initialError);

  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [createFile, setCreateFile] = useState(null);
  const [createPreview, setCreatePreview] = useState('');
  const createFileRef = useRef(null);

  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingIp, setCheckingIp] = useState(false);
  const [outboundIp, setOutboundIp] = useState('');

  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editValue, setEditValue] = useState('');
  const [editFile, setEditFile] = useState(null);
  const [editPreview, setEditPreview] = useState('');
  const [removeExistingImage, setRemoveExistingImage] = useState(false);
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    if (!createFile) {
      setCreatePreview('');
      return;
    }
    const url = URL.createObjectURL(createFile);
    setCreatePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [createFile]);

  useEffect(() => {
    if (!editFile) {
      setEditPreview('');
      return;
    }
    const url = URL.createObjectURL(editFile);
    setEditPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [editFile]);

  const clearCreateFile = () => {
    setCreateFile(null);
    if (createFileRef.current) createFileRef.current.value = '';
  };

  const handleFileSelection = (file, setFile) => {
    if (!file) {
      setFile(null);
      return;
    }
    const msg = validateImageFile(file);
    if (msg) {
      setError(msg);
      return;
    }
    setError('');
    setFile(file);
  };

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
      const imageKey = createFile ? await uploadImageFile(createFile, apiUrl) : '';
      const created = await fetchBackend(
        '/api/items',
        {
          method: 'POST',
          body: JSON.stringify({ name: trimmedName, value: value.trim(), imageKey }),
        },
        apiUrl
      );
      setItems((prev) => [created, ...prev]);
      setName('');
      setValue('');
      clearCreateFile();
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
    setEditFile(null);
    setRemoveExistingImage(false);
    setError('');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
    setEditValue('');
    setEditFile(null);
    setRemoveExistingImage(false);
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
      const payload = { name: trimmedName, value: editValue.trim() };
      if (editFile) {
        payload.imageKey = await uploadImageFile(editFile, apiUrl);
      } else if (removeExistingImage) {
        payload.imageKey = '';
      }

      const updated = await fetchBackend(
        `/api/items/${id}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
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

  const handleCheckOutboundIp = async () => {
    setCheckingIp(true);
    setError('');
    try {
      const data = await fetchBackend('/api/egress-ip', {}, apiUrl);
      setOutboundIp(data?.outboundIp || 'unknown');
    } catch (err) {
      setOutboundIp('');
      setError(err.message || 'Failed to check outbound IP');
    } finally {
      setCheckingIp(false);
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
        <div className="header-controls">
          <span className={`badge ${isHealthy ? 'badge-ok' : 'badge-err'}`}>
            ● Backend: {health}
          </span>
          {outboundIp ? <span className="badge badge-info">Outbound IP: {outboundIp}</span> : null}
          <button
            className="btn btn-secondary btn-sm"
            type="button"
            onClick={handleCheckOutboundIp}
            disabled={checkingIp}
          >
            {checkingIp ? 'Checking IP...' : 'Check Outbound IP'}
          </button>
        </div>
      </header>

      {error ? <div className="alert alert-error">{error}</div> : null}

      <section className="card">
        <form onSubmit={handleCreate}>
          <div className="form-grid">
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
              {creating ? 'Saving...' : 'Add Item'}
            </button>
          </div>

          <div className="file-row">
            <label className="file-hint" htmlFor="item-image">
              Image (optional, max 5 MB):
            </label>
            <input
              ref={createFileRef}
              id="item-image"
              className="file-input"
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              disabled={creating}
              onChange={(e) => handleFileSelection(e.target.files?.[0] || null, setCreateFile)}
            />
            {createPreview ? (
              <div className="preview-wrap">
                <img className="thumb" src={createPreview} alt="Upload preview" />
                <button
                  className="btn btn-secondary btn-sm"
                  type="button"
                  onClick={clearCreateFile}
                  disabled={creating}
                >
                  Clear
                </button>
              </div>
            ) : null}
          </div>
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
          <div className="empty">No items yet. Add one above to test MongoDB + GCS persistence.</div>
        ) : (
          <div className="item-list">
            {items.map((item) => {
              const isEditing = editingId === item._id;
              const isBusy = busyId === item._id;
              const activeEditPreview = editPreview || (!removeExistingImage ? item.imageUrl : '');

              return (
                <div className="item-row" key={item._id}>
                  {isEditing ? (
                    <div className="edit-stack">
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

                      <div className="edit-image-row">
                        {activeEditPreview ? (
                          <img className="thumb" src={activeEditPreview} alt={item.name} />
                        ) : null}
                        <input
                          className="file-input"
                          type="file"
                          accept="image/jpeg,image/png,image/webp,image/gif"
                          disabled={isBusy}
                          aria-label="Replace item image"
                          onChange={(e) => {
                            const selected = e.target.files?.[0] || null;
                            handleFileSelection(selected, setEditFile);
                            if (selected) setRemoveExistingImage(false);
                          }}
                        />
                        {item.imageUrl || editFile ? (
                          <button
                            className="btn btn-secondary btn-sm"
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setEditFile(null);
                              setRemoveExistingImage((prev) => (editFile ? false : !prev));
                            }}
                          >
                            {editFile
                              ? 'Undo file'
                              : removeExistingImage
                                ? 'Keep existing image'
                                : 'Remove image'}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="item-main">
                        {item.imageUrl ? (
                          <a href={item.imageUrl} target="_blank" rel="noreferrer">
                            <img className="thumb" src={item.imageUrl} alt={item.name} />
                          </a>
                        ) : null}
                        <div className="item-content">
                          <div className="item-name">{item.name}</div>
                          {item.value ? <div className="item-value">{item.value}</div> : null}
                          <div className="item-meta">
                            Updated: {new Date(item.updatedAt || item.createdAt).toLocaleString()}
                          </div>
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
