import { randomUUID } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import express from 'express';
import mongoose from 'mongoose';

const app = express();
app.use(express.json({ limit: '100kb' }));

const normalizeOrigin = (value) => value.trim().replace(/\/+$/, '');

const allowedOrigins = (process.env.ALLOWED_ORIGIN || 'http://localhost:3000')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.includes('*') || allowedOrigins.includes(normalizeOrigin(origin)))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Cloud Storage configuration for private image uploads
const GCS_BUCKET = (process.env.GCS_BUCKET || '').trim();
const storage = new Storage();
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const isValidImageKey = (key) =>
  typeof key === 'string' && /^items\/[a-zA-Z0-9._-]+$/.test(key) && !key.includes('..');

async function signReadUrl(imageKey) {
  if (!GCS_BUCKET || !isValidImageKey(imageKey)) return '';
  try {
    const [url] = await storage
      .bucket(GCS_BUCKET)
      .file(imageKey)
      .getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + 15 * 60 * 1000,
      });
    return url;
  } catch (err) {
    console.error(`Failed to sign read URL for ${imageKey}:`, err.message);
    return '';
  }
}

async function deleteObjectBestEffort(imageKey) {
  if (!GCS_BUCKET || !isValidImageKey(imageKey)) return;
  try {
    await storage.bucket(GCS_BUCKET).file(imageKey).delete({ ignoreNotFound: true });
  } catch (err) {
    console.error(`Failed to delete GCS object ${imageKey}:`, err.message);
  }
}

async function hydrateItem(doc) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  obj.imageUrl = obj.imageKey ? await signReadUrl(obj.imageKey) : '';
  return obj;
}

// Cloud Run startup & liveness probe
app.get('/healthz', (_req, res) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  res.status(isDbConnected ? 200 : 503).json({
    status: isDbConnected ? 'ok' : 'unhealthy',
    db: isDbConnected ? 'connected' : 'disconnected',
  });
});

// Verify backend public outbound IP (proves Cloud NAT static IP vs blocked egress)
app.get('/api/egress-ip', async (_req, res) => {
  try {
    const response = await fetch('https://api.ipify.org?format=json', {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return res.status(502).json({ error: `External IP check failed (${response.status})` });
    }
    const data = await response.json();
    res.json({ outboundIp: data.ip, provider: 'api.ipify.org' });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    res.status(isTimeout ? 504 : 502).json({
      error: isTimeout
        ? 'External request timed out (no Cloud NAT outbound route)'
        : err.message || 'External egress unreachable',
    });
  }
});

// Issue a short-lived V4 signed PUT URL for direct browser -> GCS image uploads
app.post('/api/uploads/sign', async (req, res, next) => {
  try {
    if (!GCS_BUCKET) {
      return res.status(503).json({ error: 'Image storage is not configured (GCS_BUCKET)' });
    }

    const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType.trim() : '';
    const size = Number(req.body?.size);
    const ext = ALLOWED_MIME_EXT[contentType];

    if (!ext) {
      return res.status(400).json({ error: 'Only JPEG, PNG, WebP, and GIF images are allowed' });
    }
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'Image size must be between 1 byte and 5 MB' });
    }

    const objectKey = `items/${randomUUID()}.${ext}`;
    const requiredHeaders = {
      'Content-Type': contentType,
      'x-goog-content-length-range': `1,${MAX_UPLOAD_BYTES}`,
    };

    const [uploadUrl] = await storage
      .bucket(GCS_BUCKET)
      .file(objectKey)
      .getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: Date.now() + 5 * 60 * 1000,
        contentType,
        extensionHeaders: {
          'x-goog-content-length-range': requiredHeaders['x-goog-content-length-range'],
        },
      });

    res.json({ uploadUrl, objectKey, requiredHeaders });
  } catch (err) {
    if (err?.name === 'SigningError') {
      return res.status(503).json({
        error: 'GCS URL signing requires service account credentials (Cloud Run or local ADC impersonation)',
      });
    }
    next(err);
  }
});

// Item schema & CRUD endpoints
const Item = mongoose.model(
  'Item',
  new mongoose.Schema(
    {
      name: { type: String, required: true, trim: true, maxlength: 120 },
      value: { type: String, trim: true, maxlength: 500, default: '' },
      imageKey: { type: String, trim: true, maxlength: 300, default: '' },
    },
    { timestamps: true }
  )
);

const parseItemPayload = (body) => {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const value = typeof body?.value === 'string' ? body.value.trim() : '';
  const hasImageKey = body?.imageKey !== undefined;
  const imageKey = typeof body?.imageKey === 'string' ? body.imageKey.trim() : '';
  return { name, value, hasImageKey, imageKey };
};

app.get('/api/items', async (_req, res, next) => {
  try {
    const items = await Item.find().sort({ createdAt: -1 }).limit(100).lean();
    const hydrated = await Promise.all(items.map(hydrateItem));
    res.json(hydrated);
  } catch (err) {
    next(err);
  }
});

app.post('/api/items', async (req, res, next) => {
  try {
    const { name, value, imageKey } = parseItemPayload(req.body);
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    if (imageKey && !isValidImageKey(imageKey)) {
      return res.status(400).json({ error: 'Invalid imageKey' });
    }
    const item = await Item.create({ name, value, imageKey });
    res.status(201).json(await hydrateItem(item));
  } catch (err) {
    next(err);
  }
});

app.put('/api/items/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    const { name, value, hasImageKey, imageKey } = parseItemPayload(req.body);
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    if (hasImageKey && imageKey && !isValidImageKey(imageKey)) {
      return res.status(400).json({ error: 'Invalid imageKey' });
    }

    const existing = await Item.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const oldImageKey = existing.imageKey || '';
    existing.name = name;
    if (req.body?.value !== undefined) existing.value = value;
    if (hasImageKey) existing.imageKey = imageKey;

    await existing.save();

    if (hasImageKey && oldImageKey && oldImageKey !== imageKey) {
      await deleteObjectBestEffort(oldImageKey);
    }

    res.json(await hydrateItem(existing));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/items/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    const deleted = await Item.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    if (deleted.imageKey) {
      await deleteObjectBestEffort(deleted.imageKey);
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// Global error handler (avoids leaking stack traces)
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 8080;
const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
  console.error('MONGO_URI environment variable is not set');
  process.exit(1);
}

const server = app.listen(PORT, () => {
  console.log(`Backend listening on port ${PORT}`);
});

const shutdown = (signal) => {
  console.log(`${signal} received: closing HTTP server`);
  server.close(async () => {
    await mongoose.connection.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

mongoose
  .connect(MONGO_URI, { serverSelectionTimeoutMS: 10000 })
  .then(() => {
    console.log('Connected to MongoDB');
  })
  .catch((err) => {
    console.error('MongoDB connection failed:', err);
    server.close(() => process.exit(1));
  });
