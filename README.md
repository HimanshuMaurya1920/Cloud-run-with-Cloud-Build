# Cloud Run Production Architecture (`asia-south1` / Mumbai)

This repository demonstrates a production-grade full-stack application on **Google Cloud Platform (`asia-south1`)**, built **one architectural problem at a time**: from custom domains and Load Balancing, to isolated CI/CD, private VPC-peered MongoDB Atlas, private Cloud Storage signed URLs, and a static outbound Cloud NAT IP for external API security.

> **Looking for exact setup commands and step-by-step instructions?**
> This `README.md` explains **what** we built and **why** each architectural choice was made. For **how** each part is implemented and deployed, see the dedicated guides in [Documentation Index](#4-how-to-guides-documentation-index).

---

## 1. End-to-End Architecture

![Production GCP Architecture](./docs/diagrams/architecture-overview.svg)

*(Browser image `PUT` uploads and `GET` thumbnail loads go directly between the Browser and `storage.googleapis.com/your-gcs-bucket` via short-lived V4 Signed URLs while keeping the bucket private.)*

---

## 2. Architecture Decisions — One Problem at a Time

### Part 1: Separate Public Domains & Edge Lockdown (`app.*` + `api.*`)

* **The Question / Requirement:**
  We want our Next.js frontend at `app.example.com` and Express API at `api.example.com` in Mumbai (`asia-south1`). What if native Cloud Run domain mappings aren't supported in `asia-south1`, and how do we stop users from bypassing our domains via raw `*.run.app` URLs?
* **Our Architecture:**
  * Put a **Global External Application Load Balancer** (`cloud-run-demo-lb` + `app-lb-ip`: `<LB_STATIC_IP>` + managed SSL `app-ssl-cert` + `:80` → `:443` redirect) in front of both services using regional **Serverless NEGs** (`cb-demo-frontend-neg`, `cb-demo-backend-neg`).
  * Lock down both Cloud Run services with `--ingress=internal-and-cloud-load-balancing` so raw `*.run.app` endpoints are rejected at Google's edge.
  * Enforce browser-level cross-origin isolation on `express-backend` via `ALLOWED_ORIGIN=https://app.example.com` (leaving JWT user auth ready to layer on later).
* **How it's done:** [Plan.md](./Plan.md)

---

### Part 2: Independent CI/CD Without Over-Privileged Default Accounts

* **The Question / Requirement:**
  What if we edit only the frontend or only the backend—why rebuild both? Also, our org policy blocks default Compute SAs on Cloud Build triggers, and Docker builds for Next.js inline `NEXT_PUBLIC_*` as `undefined` inside `'use client'` components.
* **Our Architecture:**
  * Split CI/CD into two independent pipelines (`back-end/cloudbuild.yaml` → `deploy-backend`, `front-end/cloudbuild.yaml` → `frontend-ciicd`) using immutable `$COMMIT_SHA` image tags in Artifact Registry (`app-images`).
  * Create a dedicated **`sa-cloudbuild`** account with `logging: CLOUD_LOGGING_ONLY` and SA-level `roles/iam.serviceAccountUser` (`actAs`) granted **only** on `sa-backend` and `sa-frontend`.
  * Read `NEXT_PUBLIC_API_URL` dynamically on the Next.js server (`force-dynamic` in `page.js`) and pass it as a prop to `ItemsCrud.js` so Cloud Run `--set-env-vars` works without rebuilding images per environment.
* **How it's done:** [CloudBuild-Plan.md](./CloudBuild-Plan.md)

---

### Part 3: Private Database Connectivity Without `0.0.0.0/0` or NAT Fees

* **The Question / Requirement:**
  Cloud Run has dynamic outbound IPs, forcing `0.0.0.0/0` in MongoDB Atlas. What if the requirement is **zero public internet exposure** on the database—and why shouldn't we route heavy DB traffic through Cloud NAT (`$0.045/GiB`)?
* **Our Architecture:**
  * Upgrade MongoDB Atlas in `asia-south1` to **`M10+`** (required for private networking) and create a scoped DB user (`app_user` with `readWrite` on `appdb` only).
  * Create a custom-mode VPC (`cloud-run-demo-vpc`) and subnet (`cloud-run-subnet`, `10.10.0.0/24`) in `asia-south1`, attach **Direct VPC Egress** (`$0/hr` connector cost) to `express-backend`, and establish **VPC Peering** (`peering-coonection-to-mongo`) with Atlas (`allow-run-to-atlas-mongo` on `tcp:27017`).
  * Delete `0.0.0.0/0` in Atlas (allowing only `10.10.0.0/24`), store the private peering URI in Secret Manager as `Private-Mongo-URI`, and bind `roles/secretmanager.secretAccessor` **per-secret** to `sa-backend` only.
* **How it's done:** [VPC-Peering-Plan.md](./VPC-Peering-Plan.md)

---

### Part 4: Private Image Uploads Without Public Buckets or Key Files

* **The Question / Requirement:**
  The CRUD app needs image upload, preview, replace, and delete stored in Cloud Storage. What if the bucket must stay **strictly private** (no public URLs), we don't want JSON key files inside containers, and we want to avoid proxying large files through Cloud Run?
* **What If It's a Protected System With JWT Auth — Backend Proxy vs. Signed URL?**
  * **Backend Proxy (`Browser (JWT + File) → Backend → GCS`):** Best for small files (`<= 2–5 MB`) when you need synchronous magic-byte checks, EXIF stripping, or resizing before storage—at the cost of Cloud Run RAM and the 32 MiB HTTP/1 body limit.
  * **JWT + Signed URL (`Browser (JWT) → Backend Signs → Browser PUTs to GCS`):** Best for larger files (`> 5 MB`) and high scale with zero Cloud Run byte buffering; pair with a `temp/${user.uid}/` prefix, a 24h GCS lifecycle cleanup rule for abandoned uploads, and user-ownership checks on save.
* **Our Architecture:**
  * Create `your-gcs-bucket` in `asia-south1` with **Uniform Bucket-Level Access** and **Public Access Prevention enforced**.
  * Grant `sa-backend` `roles/storage.objectUser` **per-bucket** on `your-gcs-bucket` only, plus `roles/iam.serviceAccountTokenCreator` **on itself** so `@google-cloud/storage` uses IAM `signBlob` without static key files.
  * Browser requests a 5-minute V4 `PUT` signed URL (`POST /api/uploads/sign` with MIME & 5 MB size lock), uploads directly to GCS, saves `imageKey` in MongoDB, displays thumbnails via 15-minute V4 `GET` signed URLs, and cleans up old objects on replace/delete.
* **How it's done:** [GCS-Upload-Plan.md](./GCS-Upload-Plan.md)

![Private Cloud Storage Upload & Read Flow](./docs/diagrams/private-gcs-upload-flow.svg)

---

### Part 5: Static Outbound IP for External APIs (Protecting Against Key Leaks)

* **The Question / Requirement:**
  In production, external APIs (OpenAI, Anthropic Claude, payment providers) need IP whitelisting so a leaked API key cannot be abused from arbitrary IPs. How do we force a **single static outbound IP** for external calls *without* paying Cloud NAT `$0.045/GiB` fees on our MongoDB or GCS traffic?
* **Our Architecture:**
  * Enable **Private Google Access** on `cloud-run-subnet`, attach **Cloud Router** (`cloud-run-demo-router`) + **Cloud NAT** (`cloud-run-demo-nat`) with manual static IP **`nat-static-ip` (`<NAT_STATIC_IP>`)**, and set `--vpc-egress=all-traffic` on `express-backend`.
  * **Traffic split:** MongoDB Atlas still traverses **VPC Peering** (`$0` NAT fee), Google APIs (Secret Manager, GCS, `signBlob`) traverse **Private Google Access** (`$0` NAT fee), and **only** external internet calls exit through **`<NAT_STATIC_IP>`**.
  * Verified end-to-end with the `GET /api/egress-ip` demo (`504` timeout before NAT → `<NAT_STATIC_IP>` after NAT).
* **How it's done:** [CloudNAT-Egress-Plan.md](./CloudNAT-Egress-Plan.md)

![Static Cloud NAT IP & Key-Leak Defense](./docs/diagrams/egress-nat-key-protection.svg)

---

## 3. Identity & Least-Privilege Summary (`your-gcp-project-id`)

| Service Account | Purpose | Key Least-Privilege Boundaries |
| :--- | :--- | :--- |
| **`sa-backend`** | Runs `express-backend` | **0 project-wide roles.** Per-secret `secretAccessor` (`Private-Mongo-URI` only), per-bucket `objectUser` (`your-gcs-bucket` only), self `serviceAccountTokenCreator` (`signBlob`). |
| **`sa-frontend`** | Runs `nextjs-frontend` | **0 project-wide roles.** Minimal runtime identity only. |
| **`sa-cloudbuild`** | Runs CI/CD triggers | Project `run.admin`, `artifactregistry.writer`, `cloudbuild.builds.builder`, `logging.logWriter`; SA-level `serviceAccountUser` **only** on `sa-backend` and `sa-frontend`. |

---

## 4. How-To Guides (Documentation Index)

| Document | Covers |
| :--- | :--- |
| [Plan.md](./Plan.md) | Core Cloud Run deployment, Global External Load Balancer (`cloud-run-demo-lb`), DNS & SSL (`app-ssl-cert`) |
| [CloudBuild-Plan.md](./CloudBuild-Plan.md) | `sa-cloudbuild` setup, IAM scopes, GitHub repo connection, and triggers (`deploy-backend`, `frontend-ciicd`) |
| [VPC-Peering-Plan.md](./VPC-Peering-Plan.md) | Atlas `M10+`, scoped DB `app_user`, `cloud-run-demo-vpc`, `peering-coonection-to-mongo`, and `Private-Mongo-URI` |
| [GCS-Upload-Plan.md](./GCS-Upload-Plan.md) | Private bucket (`your-gcs-bucket`), CORS, `signBlob` V4 signed URLs, and image CRUD flow |
| [CloudNAT-Egress-Plan.md](./CloudNAT-Egress-Plan.md) | `cloud-run-demo-router`, `cloud-run-demo-nat` (`<NAT_STATIC_IP>`), `/api/egress-ip` demo, and key-leak defense |
| [AGENTS.md](./AGENTS.md) | Repository context, development guardrails, and strict read-only cloud infrastructure rules |
