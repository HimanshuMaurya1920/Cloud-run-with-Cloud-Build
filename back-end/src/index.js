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

// Cloud Run startup & liveness probe
app.get('/healthz', (_req, res) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  res.status(isDbConnected ? 200 : 503).json({
    status: isDbConnected ? 'ok' : 'unhealthy',
    db: isDbConnected ? 'connected' : 'disconnected',
  });
});

// Item schema & CRUD endpoints
const Item = mongoose.model(
  'Item',
  new mongoose.Schema(
    {
      name: { type: String, required: true, trim: true, maxlength: 120 },
      value: { type: String, trim: true, maxlength: 500, default: '' },
    },
    { timestamps: true }
  )
);

const parseItemPayload = (body) => {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const value = typeof body?.value === 'string' ? body.value.trim() : '';
  return { name, value };
};

app.get('/api/items', async (_req, res, next) => {
  try {
    const items = await Item.find().sort({ createdAt: -1 }).limit(100).lean();
    res.json(items);
  } catch (err) {
    next(err);
  }
});

app.post('/api/items', async (req, res, next) => {
  try {
    const { name, value } = parseItemPayload(req.body);
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    const item = await Item.create({ name, value });
    res.status(201).json(item);
  } catch (err) {
    next(err);
  }
});

app.put('/api/items/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    const { name, value } = parseItemPayload(req.body);
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    const update = req.body?.value !== undefined ? { name, value } : { name };
    const item = await Item.findByIdAndUpdate(req.params.id, update, {
      new: true,
      runValidators: true,
    });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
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
