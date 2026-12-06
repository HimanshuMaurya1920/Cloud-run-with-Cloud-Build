# Cloud Storage Image Upload Plan (`asia-south1` / Private Bucket + V4 Signed URLs)

Plan to add optional **image upload, preview, update, and delete** to the visual CRUD (`front-end/` + `back-end/`), storing images in a **private Google Cloud Storage (GCS) bucket** in `asia-south1` using **V4 Signed URLs**—with **zero public bucket access** and **zero static JSON key files**.

---

## 1. Architecture Overview

```text
[Browser: app.example.com]
   │
   ├─ 1. POST /api/uploads/sign ({ contentType, size })
   │       ▼
   │  [Cloud Run: express-backend] (sa-backend)
   │   • Validates MIME type & size (<= 5 MB)
   │   • Uses IAM signBlob (Private Google Access -> iamcredentials.googleapis.com)
   │   • Returns { uploadUrl (5m PUT), objectKey: "items/<uuid>.<ext>" }
   │
   ├─ 2. PUT <uploadUrl> (direct Browser ──▶ GCS Bucket, CORS enabled)
   │       ▼
   │  [Private GCS Bucket: asia-south1]
   │   • Uniform Bucket-Level Access + Public Access Prevention ON
   │   • Per-bucket IAM: sa-backend -> roles/storage.objectUser
   │
   ├─ 3. POST /api/items or PUT /api/items/:id ({ name, value, imageKey })
   │       ▼
   │  [express-backend] ──▶ [MongoDB Atlas (VPC Peered)]
   │   • Saves imageKey (deletes old GCS object on replace/delete)
   │
   └─ 4. GET /api/items
           ▼
      [express-backend] signs 15-min V4 read URL (imageUrl) per item
      Browser loads <img src={imageUrl} /> directly from GCS
```

### Why V4 Signed URLs + Private Bucket?
* **Private by default:** Public Access Prevention is enabled on the bucket—no object is ever exposed via guessable public URLs.
* **No 32 MiB Cloud Run body limit or backend memory spike:** Image bytes go directly between Browser and GCS; `express-backend` only signs short-lived URLs and stores `imageKey` in MongoDB.
* **No static JSON key files:** On Cloud Run, `@google-cloud/storage` automatically signs URLs via Google's `iamcredentials` `signBlob` API using `sa-backend` (travels internally via **Private Google Access** at `\$0` NAT cost).
* **Least-privilege per-bucket IAM:** `sa-backend` gets `roles/storage.objectUser` scoped strictly to the single upload bucket (matching your per-secret IAM pattern on `Private-Mongo-URI`).

---

## 2. Step 1: GCP Infrastructure Setup (User Commands)

> [!NOTE]
> Per `AGENTS.md` read-only cloud rules, run these `gcloud` commands yourself once ready.

### A. Enable IAM Credentials API (Required for Keyless `signBlob`)
```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"
export BUCKET_NAME="your-gcs-bucket"

gcloud config set project $PROJECT_ID

gcloud services enable iamcredentials.googleapis.com
```

### B. Create Private GCS Bucket in `asia-south1`
```bash
gcloud storage buckets create gs://${BUCKET_NAME} \
  --location=${REGION} \
  --uniform-bucket-level-access \
  --public-access-prevention
```

### C. Configure Bucket CORS for Direct Browser `PUT` Uploads
Create a temporary `cors.json` allowing your frontend origin (`https://app.example.com`) and local dev (`http://localhost:3000`):
```bash
cat <<'EOF' > /tmp/gcs-cors.json
[
  {
    "origin": ["https://app.example.com", "http://localhost:3000"],
    "method": ["PUT", "GET", "HEAD", "OPTIONS"],
    "responseHeader": ["Content-Type", "Content-Length", "x-goog-content-length-range", "Access-Control-Allow-Origin"],
    "maxAgeSeconds": 3600
  }
]
EOF

gcloud storage buckets update gs://${BUCKET_NAME} --cors-file=/tmp/gcs-cors.json
rm -f /tmp/gcs-cors.json
```

### D. Grant Least-Privilege IAM to `sa-backend`
```bash
export BACKEND_SA="sa-backend@${PROJECT_ID}.iam.gserviceaccount.com"

# 1. Per-bucket permission: read, write, overwrite, and delete objects in THIS bucket only
gcloud storage buckets add-iam-policy-binding gs://${BUCKET_NAME} \
  --member="serviceAccount:${BACKEND_SA}" \
  --role="roles/storage.objectUser"

# 2. Self-signing permission: allows Cloud Run's sa-backend to call IAM signBlob without a JSON key
gcloud iam service-accounts add-iam-policy-binding ${BACKEND_SA} \
  --member="serviceAccount:${BACKEND_SA}" \
  --role="roles/iam.serviceAccountTokenCreator"
```

### E. Set `GCS_BUCKET` on `express-backend`
```bash
gcloud run services update express-backend \
  --region=${REGION} \
  --update-env-vars=GCS_BUCKET=${BUCKET_NAME}
```
*(Note: `back-end/cloudbuild.yaml` also passes `--update-env-vars=GCS_BUCKET=your-gcs-bucket` so `GCS_BUCKET` is preserved alongside `ALLOWED_ORIGIN` across CI/CD deployments.)*

---

## 3. Step 2: Application Code Changes (Implemented)

### A. Back-End (`back-end/`)
1. **`back-end/package.json`:** Add `@google-cloud/storage`.
2. **`back-end/src/index.js`:**
   * Update `Item` schema to include `imageKey: { type: String, trim: true, maxlength: 300, default: '' }`.
   * Add `POST /api/uploads/sign`:
     * Validates `contentType` against allowed image MIME types (`image/jpeg`, `image/png`, `image/webp`, `image/gif`) and `size` (`1` byte to `5 MB`).
     * Validates `GCS_BUCKET` is configured (returns `503` if unset so non-image CRUD still works locally without GCS).
     * Generates a safe object key `items/<crypto.randomUUID()>.<ext>` (never trusts client-supplied paths).
     * Signs a 5-minute V4 `write` URL locking `contentType` and `extensionHeaders: { 'x-goog-content-length-range': '1,5242880' }`, and returns `{ uploadUrl, objectKey, requiredHeaders }` so the browser sends matching headers.
   * Update `GET /api/items`, `POST /api/items`, and `PUT /api/items/:id`:
     * Validate `imageKey` starts with `items/` (prevents arbitrary bucket key references).
     * Hydrate a 15-minute V4 `read` URL (`imageUrl`) whenever `item.imageKey` is non-empty.
   * Update `PUT /api/items/:id` and `DELETE /api/items/:id`:
     * Best-effort cleanup of the previous GCS object (`delete({ ignoreNotFound: true })`) whenever an image is replaced, cleared, or the item is deleted.

### B. Front-End (`front-end/`)
1. **`front-end/src/components/ItemsCrud.js`:**
   * Add optional image file input (`accept="image/jpeg,image/png,image/webp,image/gif"`) + client-side size check (`<= 5 MB`) and local preview in the **Add Item** form.
   * Upload flow on submit: if a file is chosen → `POST /api/uploads/sign` → `fetch(uploadUrl, { method: 'PUT', headers: requiredHeaders, body: file })` → `POST /api/items` with `imageKey`.
   * Display image thumbnail on each item card when `item.imageUrl` is present.
   * In inline **Edit** mode: allow replacing the image with a new file or clicking **Remove image** (`imageKey: ''`).
2. **`front-end/src/app/globals.css`:**
   * Add clean styles for the file input, preview thumbnail, and item card image.

---

## 4. Step 3: Local Testing Note

Since Cloud Run uses `sa-backend` metadata credentials automatically, local testing of signed URLs requires Application Default Credentials with `sa-backend` impersonation (your user needs `roles/iam.serviceAccountTokenCreator` on `sa-backend` for local dev):
```bash
gcloud auth application-default login --impersonate-service-account=sa-backend@your-gcp-project-id.iam.gserviceaccount.com
```
Add `GCS_BUCKET=your-gcs-bucket` to `back-end/.env` when testing image uploads locally (without ADC impersonation, `/api/uploads/sign` returns `503` cleanly while text CRUD continues working normally).

---

## 5. Verification Plan

1. Run `node --check back-end/src/index.js` and `npm --prefix front-end run build` locally.
2. Verify bucket security (`uniformBucketLevelAccess: true`, `publicAccessPrevention: enforced`, `sa-backend` scoped to bucket only).
3. Test via `https://app.example.com`:
   * Create item **with image** → confirm upload `PUT` succeeds (200), MongoDB stores `imageKey`, and thumbnail loads.
   * Create item **without image** → confirm still optional and works.
   * Edit item to **replace image** → confirm new image loads and old object is removed from GCS.
   * Delete item → confirm MongoDB doc and GCS object are both deleted.

---

## 6. Production Auth Design: Backend Proxy vs. JWT + Signed URLs

When adding **JWT authentication** for a protected production system, there are two valid upload patterns:

| Aspect | **Option A: Backend Proxy (`Browser ──(JWT + File)──▶ Backend ──▶ GCS`)** | **Option B: Signed URL (`Browser ──(JWT)──▶ Backend Signs ──▶ Browser PUTs to GCS`)** |
| :--- | :--- | :--- |
| **Best For** | Small files (`<= 2–5 MB`, e.g., avatars, receipts) needing strict sync checks | Medium/large files (`> 5 MB`, media, PDFs, videos) & high upload concurrency |
| **Validation & Security** | Strongest sync control: backend inspects **magic bytes**, strips EXIF metadata, resizes, or virus-scans before saving | Backend verifies JWT, scopes key to `temp/${user.uid}/${uuid}.${ext}`, locks `Content-Type` & `x-goog-content-length-range` at GCS edge |
| **Cloud Run Load & Limits** | Buffers bytes through Cloud Run RAM/CPU; capped by Cloud Run's **32 MiB HTTP/1** body limit | Zero Cloud Run memory/bandwidth load; browser uploads directly to GCS edge |
| **Orphaned Files** | None (single atomic backend workflow) | Add a `temp/` prefix + **24h GCS Lifecycle Delete rule**, then move to `items/${user.uid}/...` on `POST /api/items` (verifying ownership) |
| **EXIF / Malware Scan** | Synchronous inside Express (`sharp`, ClamAV, etc.) | Asynchronous via **GCS → Eventarc → Cloud Run worker** after upload |

* **Rule of thumb:** Use **Option A** for small images requiring synchronous inspection/resizing; use **Option B** (with JWT + `temp/` lifecycle cleanup + per-user key ownership checks) for larger files or high scale. Read access in both cases uses short-lived V4 `GET` signed URLs (or Cloud CDN + Signed URLs) so the bucket remains 100% private.
