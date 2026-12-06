---
description: Project architecture context and strict read-only cloud infrastructure rules for this repository.
---

# Project Instructions & Cloud Safety Rules

## 1. Strict Cloud & Infrastructure Rule (READ-ONLY)

* **ONLY READ cloud, GCP, or any external cloud infrastructure.**
  * Allowed: read-only inspection commands (`gcloud ... list`, `gcloud ... describe`, `gcloud logging read`, `dig`, read-only `curl` health checks).
* **NEVER create, modify, deploy, update, or delete** any cloud or GCP infrastructure resources.
  * Forbidden: `gcloud run deploy`, `gcloud builds submit`, `gcloud builds triggers create/run`, `gcloud compute ... create/update/delete`, `gcloud iam ... add/remove-iam-policy-binding`, `gcloud secrets create/versions`, DNS edits, MongoDB Atlas changes, or any other mutating cloud CLI/API call.
* When cloud infrastructure changes or deployments are needed, **provide the exact commands or instructions for the user to review and execute themselves**.

---

## 2. Repository Architecture (`asia-south1` / Mumbai)

* **`back-end/`** — Express + Mongoose ESM API (`express-backend` on Cloud Run, port `8080`)
  * `src/index.js`: `/healthz` readiness/liveness probe (`200` when MongoDB connected, `503` otherwise), `/api/items` CRUD (`name`, optional `value`, optional `imageKey`/`imageUrl`), `/api/uploads/sign` V4 signed GCS upload URLs (`GCS_BUCKET`), `/api/egress-ip` static NAT demo check, CORS via `ALLOWED_ORIGIN`, `SIGTERM`/`SIGINT` graceful shutdown.
  * Local run: `cd back-end && npm start` (uses `node --env-file-if-exists=.env src/index.js`).
  * `cloudbuild.yaml`: Builds `./back-end`, pushes `backend:$COMMIT_SHA` to Artifact Registry, deploys `express-backend` (`sa-backend`, per-secret IAM on `Private-Mongo-URI`, `--update-secrets=MONGO_URI=Private-Mongo-URI:latest`, `--update-env-vars=GCS_BUCKET=your-gcs-bucket`, Direct VPC Egress via `cloud-run-demo-vpc` / `cloud-run-subnet` with `all-traffic`, `--ingress=internal-and-cloud-load-balancing`, `--allow-unauthenticated`).
* **`front-end/`** — Next.js 15 standalone app (`nextjs-frontend` on Cloud Run, port `3000`)
  * `src/app/page.js`: Dynamic SSR (`force-dynamic`) reading `NEXT_PUBLIC_API_URL` at runtime and passing `apiUrl`, initial health, and initial items to `src/components/ItemsCrud.js`.
  * `src/components/ItemsCrud.js`: Client visual CRUD UI calling the backend API over CORS.
  * `src/app/api/healthz/route.js`: Cloud Run health probe (`/api/healthz`).
  * `cloudbuild.yaml`: Builds `./front-end`, pushes `frontend:$COMMIT_SHA`, deploys `nextjs-frontend` (`sa-frontend`, `--ingress=internal-and-cloud-load-balancing`, `--allow-unauthenticated`).
* **Documentation:**
  * `Plan.md`: Full GCP deployment, Global External Application Load Balancer (`cloud-run-demo-lb-target-proxy` / `cloud-run-demo-lb`, Serverless NEGs `cb-demo-frontend-neg` / `cb-demo-backend-neg`, `app.example.com` / `api.example.com`), Secret Manager (`Private-Mongo-URI`), and MongoDB Atlas architecture.
  * `CloudBuild-Plan.md`: Cloud Build triggers (`deploy-backend` / `frontend-ciicd`) running under `sa-cloudbuild`.
  * `VPC-Peering-Plan.md`: Private MongoDB Atlas (`M10+`) VPC peering (`peering-coonection-to-mongo` on `cloud-run-demo-vpc` / `cloud-run-subnet`) with Direct VPC Egress (`private-ranges-only`), firewall `allow-run-to-atlas-mongo`, and least-privilege DB user.
  * `GCS-Upload-Plan.md`: Private Cloud Storage bucket (`your-gcs-bucket`) + V4 signed URL image upload architecture (`sa-backend` per-bucket `roles/storage.objectUser` + self `roles/iam.serviceAccountTokenCreator`).
  * `CloudNAT-Egress-Plan.md`: Static outbound IP (`nat-static-ip` `<NAT_STATIC_IP>`) via `cloud-run-demo-router` + `cloud-run-demo-nat` with `--vpc-egress=all-traffic`, demo `/api/egress-ip`, and IP-allowlist protection against API key leaks.

---

## 3. Development Guardrails

* Never expose, print, or commit `.env*` files or `MONGO_URI` secrets (`.gitignore` and both `.dockerignore` files exclude `.env*` and `node_modules/`).
* Keep `NEXT_PUBLIC_API_URL` read dynamically on the server in `front-end/src/app/page.js` (do not read `process.env.NEXT_PUBLIC_API_URL` directly inside `'use client'` components, or Docker builds will inline `undefined`).
* Keep `options: { logging: CLOUD_LOGGING_ONLY }` in both `cloudbuild.yaml` files so custom/user-managed Cloud Build service accounts (`sa-cloudbuild`) work without GCS log bucket errors.
* Test front-end builds locally with `npm --prefix front-end run build` and syntax-check back-end with `node --check back-end/src/index.js`.

