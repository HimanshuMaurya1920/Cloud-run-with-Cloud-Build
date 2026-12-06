# Production GCP Deployment & Architecture Plan (`asia-south1` / Mumbai)

## 1. Architecture Overview (Global Load Balancer + Separate Domains)

All compute and database services are co-located in **Mumbai (`asia-south1`)** for low database latency, data residency compliance, and zero cross-region egress fees. A **Global External Application Load Balancer** terminates HTTPS for `app.domain.com` and `api.domain.com` and routes traffic via Serverless NEGs to Cloud Run services locked down with `--ingress=internal-and-cloud-load-balancing` (blocking direct `*.run.app` access).

```text
[Browser / User / Mobile Client]
       │ HTTPS (app.domain.com / api.domain.com)
       ▼
┌──────────────────────────────────────────────────────────┐
│ Global External Application Load Balancer                │
│ • Static Global IP + Managed SSL (app & api domains)     │
│ • Optional Cloud Armor (WAF / Rate Limiting)             │
└────────────┬────────────────────────────────┬────────────┘
             │ Host: app.domain.com           │ Host: api.domain.com
             │ (Serverless NEG: asia-south1)  │ (Serverless NEG: asia-south1)
             ▼                                ▼
┌─────────────────────────────────┐  ┌─────────────────────────────────────┐
│ Cloud Run: nextjs-frontend      │  │ Cloud Run: express-backend          │
│ SA: sa-frontend                 │  │ SA: sa-backend                      │
│ Ingress: internal-and-cloud-lb  │  │ Ingress: internal-and-cloud-lb      │
│ Port: 3000 | Health: /api/healthz  │ Port: 8080 | Health: /healthz       │
└─────────────────────────────────┘  │ CORS: ALLOWED_ORIGIN=app.domain.com │
                                     └──────┬──────────────────────┬───────┘
                                            │ IAM Secret Read      │ TLS (SCRAM-SHA-256)
                                            ▼                      ▼
                                     ┌──────────────────────┐  ┌─────────────────────────────┐
                                     │ Secret Manager       │  │ MongoDB Atlas M10+ (Mumbai) │
                                     │ (Private-Mongo-URI)  │  │ VPC Peering (asia-south1)   │
                                     └──────────────────────┘  └─────────────────────────────┘
```

### Core Components

* **Edge / Routing:** **Global External Application Load Balancer** (`EXTERNAL_MANAGED`) with Google-managed SSL for `app.domain.com` and `api.domain.com`, routing via **Serverless NEGs** in `asia-south1`.
* **Frontend (`nextjs-frontend`):** Cloud Run service (`asia-south1`) on port `3000`, restricted to `--ingress=internal-and-cloud-load-balancing` (`--allow-unauthenticated` at service level since LB fronts it).
* **Backend (`express-backend`):** Cloud Run service (`asia-south1`) on port `8080`, restricted to `--ingress=internal-and-cloud-load-balancing` (`--allow-unauthenticated` at service level). Enforces **CORS** (`ALLOWED_ORIGIN=https://app.domain.com`) for browser requests *(JWT verification deferred to a later phase)*.
* **Database:** **MongoDB Atlas** (`M10+`) hosted on GCP (`asia-south1`), connected privately via VPC Peering (`peering-coonection-to-mongo`, see [VPC-Peering-Plan.md](./VPC-Peering-Plan.md)).
* **Docker Registry:** **Google Artifact Registry** (`asia-south1-docker.pkg.dev`).
* **CI/CD:** Two independent **Cloud Build** pipelines (`back-end/cloudbuild.yaml` and `front-end/cloudbuild.yaml`).
* **Secrets:** **Google Secret Manager** injecting `MONGO_URI` from `Private-Mongo-URI:latest` via per-secret IAM binding to `sa-backend` only (zero `.env` files or credentials in images).

---

## 2. Repository Structure

```text
├── back-end/
│   ├── src/
│   │   └── index.js            # Express service + CORS + /healthz + SIGTERM shutdown
│   ├── .dockerignore
│   ├── Dockerfile
│   ├── package.json
│   └── cloudbuild.yaml         # Independent CI/CD pipeline for backend
├── front-end/
│   ├── public/
│   │   └── .gitkeep
│   ├── src/
│   │   ├── app/
│   │   │   ├── api/healthz/
│   │   │   │   └── route.js    # Cloud Run health probe
│   │   │   ├── layout.js
│   │   │   └── page.js
│   │   └── lib/
│   │       └── backend.js      # Public API fetch wrapper
│   ├── .dockerignore
│   ├── Dockerfile
│   ├── next.config.mjs
│   ├── package.json
│   └── cloudbuild.yaml         # Independent CI/CD pipeline for frontend
├── .gitignore
├── AGENTS.md
├── CloudBuild-Plan.md
├── CloudNAT-Egress-Plan.md
├── GCS-Upload-Plan.md
├── Plan.md
├── README.md
└── VPC-Peering-Plan.md
```

---

## 3. Step-by-Step GCP Infrastructure Setup

Run these commands once in Cloud Shell or your terminal with `gcloud` authenticated.

### Step 1: Set Project & Enable APIs

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"

gcloud config set project $PROJECT_ID

gcloud services enable \
  run.googleapis.com \
  compute.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com
```

### Step 2: Create Artifact Registry (Docker)

```bash
gcloud artifacts repositories create app-images \
  --repository-format=docker \
  --location=$REGION \
  --description="Docker images for frontend and backend"
```

### Step 3: Create Least-Privilege Service Accounts

```bash
# Backend Service Account
gcloud iam service-accounts create sa-backend \
  --display-name="Express Backend Cloud Run SA"

# Frontend Service Account
gcloud iam service-accounts create sa-frontend \
  --display-name="Next.js Frontend Cloud Run SA"
```

### Step 4: Configure MongoDB Atlas & Secret Manager

1. In **MongoDB Atlas**, deploy a cluster on **Google Cloud** → **Mumbai (`asia-south1`)**.
2. Create a DB user (`app_user`) with `readWrite` role on your database.
3. Under **Network Access**, allow `0.0.0.0/0` (protected by TLS + SCRAM-SHA-256) *or* configure Cloud NAT with a static IP in `asia-south1` and whitelist only that IP.
4. Store the connection string in **Secret Manager** using a **per-secret IAM binding** (do not grant project-wide `secretAccessor`):

```bash
echo -n "mongodb+srv://app_user:<PASSWORD>@cluster0-pri.xxxxx.mongodb.net/appdb?retryWrites=true&w=majority" | \
  gcloud secrets create Private-Mongo-URI --data-file=-

# Per-secret IAM: Allow ONLY sa-backend to read Private-Mongo-URI (not project-wide)
gcloud secrets add-iam-policy-binding Private-Mongo-URI \
  --member="serviceAccount:sa-backend@${PROJECT_ID}.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

---

## 4. Service Runtime & Container Contracts

Architectural requirements that each container must satisfy for Cloud Run behind the Load Balancer:

| Concern | `express-backend` | `nextjs-frontend` |
| :--- | :--- | :--- |
| **Ingress / Auth** | `--ingress=internal-and-cloud-load-balancing` + `--allow-unauthenticated` (LB-only; CORS restricted to `ALLOWED_ORIGIN`) | `--ingress=internal-and-cloud-load-balancing` + `--allow-unauthenticated` (LB-only) |
| **Service Account** | `sa-backend` (per-secret accessor on `Private-Mongo-URI`) | `sa-frontend` (minimal identity, no extra IAM roles) |
| **Listening Port** | `process.env.PORT \|\| 8080` | `3000` |
| **Health Probe** | `GET /healthz` (returns `200` when DB connected, `503` otherwise) | `GET /api/healthz` (returns `200`) |
| **Runtime User** | Non-root (`USER node`) | Non-root (`USER node`) |
| **Shutdown** | Handles `SIGTERM` (closes HTTP server & DB pool cleanly) | Handles `SIGTERM` |
| **Config / Secrets** | `MONGO_URI=Private-Mongo-URI:latest`, `ALLOWED_ORIGIN` (env var) | `NEXT_PUBLIC_API_URL` (env var, e.g. `https://api.example.com`) |

### Shared `.dockerignore` (Place in both `front-end/` and `back-end/`)

```text
node_modules
.next
.git
.env*
npm-debug.log
```

### CORS & Edge Security Boundary

* **Browser-to-API flow:** Users load `https://app.domain.com` and call `https://api.domain.com`, both served through the Load Balancer.
* **Direct `.run.app` URLs blocked:** Because both Cloud Run services use `--ingress=internal-and-cloud-load-balancing`, direct requests to `*.run.app` are rejected at Google's edge (`404`), forcing all traffic through the Load Balancer (and optional Cloud Armor WAF/rate-limiting policies).
* **CORS policy on `express-backend`:**
  * Reads `ALLOWED_ORIGIN` (e.g. `https://app.domain.com`, comma-separated for multiple origins).
  * Responds to `OPTIONS` preflight requests with `204` and returns `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, and `Vary: Origin`.
* **Security note:** CORS is enforced by browsers, not by `curl`/Postman/bots. JWT verification is skipped for now and can be added to `express-backend` (or enforced with Cloud Armor rules) when locking down non-browser callers.

---

## 5. Initial Manual Deployment & Global Load Balancer Setup

### Step 1: Build & Deploy Cloud Run Services (LB-Only Ingress)

```bash
# 1. Build & Push Initial Images
gcloud builds submit ./back-end \
  --ignore-file=./back-end/.dockerignore \
  --tag=${REGION}-docker.pkg.dev/${PROJECT_ID}/app-images/backend:init

gcloud builds submit ./front-end \
    --ignore-file=./front-end/.dockerignore \
    --tag=${REGION}-docker.pkg.dev/${PROJECT_ID}/app-images/frontend:init

# 2. Deploy Backend (LB-only ingress + VPC + GCS + CORS)
gcloud run deploy express-backend \
  --image=${REGION}-docker.pkg.dev/${PROJECT_ID}/app-images/backend:init \
  --region=${REGION} \
  --service-account=sa-backend@${PROJECT_ID}.iam.gserviceaccount.com \
  --set-secrets=MONGO_URI=Private-Mongo-URI:latest \
  --set-env-vars=ALLOWED_ORIGIN=https://app.example.com,GCS_BUCKET=your-gcs-bucket \
  --network=cloud-run-demo-vpc \
  --subnet=cloud-run-subnet \
  --vpc-egress=all-traffic \
  --ingress=internal-and-cloud-load-balancing \
  --allow-unauthenticated \
  --port=8080 \
  --min-instances=0 \
  --max-instances=1 \
  --startup-probe=httpGet.path=/healthz,httpGet.port=8080,initialDelaySeconds=5,periodSeconds=10 \
  --liveness-probe=httpGet.path=/healthz,httpGet.port=8080,periodSeconds=30

# 3. Deploy Frontend (LB-only ingress)
gcloud run deploy nextjs-frontend \
  --image=${REGION}-docker.pkg.dev/${PROJECT_ID}/app-images/frontend:init \
  --region=${REGION} \
  --service-account=sa-frontend@${PROJECT_ID}.iam.gserviceaccount.com \
  --set-env-vars=NEXT_PUBLIC_API_URL=https://api.example.com/ \
  --ingress=internal-and-cloud-load-balancing \
  --allow-unauthenticated \
  --port=3000 \
  --min-instances=0 \
  --max-instances=1 \
  --startup-probe=httpGet.path=/api/healthz,httpGet.port=3000,initialDelaySeconds=3,periodSeconds=10 \
  --liveness-probe=httpGet.path=/api/healthz,httpGet.port=3000,periodSeconds=30
```

### Step 2: Provision the Global External Application Load Balancer

Replace `app.domain.com` and `api.domain.com` with your actual domains.

```bash
# 1. Reserve a static global external IPv4 address
gcloud compute addresses create app-lb-ip \
  --ip-version=IPV4 \
  --global

gcloud compute addresses describe app-lb-ip --global --format='value(address)'

# 2. Create Serverless NEGs in asia-south1 for both Cloud Run services
gcloud compute network-endpoint-groups create cb-demo-frontend-neg \
  --region=${REGION} \
  --network-endpoint-type=serverless \
  --cloud-run-service=nextjs-frontend

gcloud compute network-endpoint-groups create cb-demo-backend-neg \
  --region=${REGION} \
  --network-endpoint-type=serverless \
  --cloud-run-service=express-backend

# 3. Create Global Backend Services and attach the NEGs
gcloud compute backend-services create cb-demo-frontend-bs \
  --global \
  --load-balancing-scheme=EXTERNAL_MANAGED

gcloud compute backend-services add-backend cb-demo-frontend-bs \
  --global \
  --network-endpoint-group=cb-demo-frontend-neg \
  --network-endpoint-group-region=${REGION}

gcloud compute backend-services create cb-demo-backend-bs \
  --global \
  --load-balancing-scheme=EXTERNAL_MANAGED

gcloud compute backend-services add-backend cb-demo-backend-bs \
  --global \
  --network-endpoint-group=cb-demo-backend-neg \
  --network-endpoint-group-region=${REGION}

# 4. Create URL Map with host-based routing
# Default / app.example.com -> frontend; api.example.com -> backend
gcloud compute url-maps create cloud-run-demo-lb \
  --default-service=cb-demo-frontend-bs \
  --global

gcloud compute url-maps add-path-matcher cloud-run-demo-lb \
  --path-matcher-name=path-matcher-1 \
  --default-service=cb-demo-backend-bs \
  --new-hosts=api.example.com \
  --global

# 5. Provision Google-managed SSL certificate for both domains
gcloud compute ssl-certificates create app-ssl-cert \
  --domains=app.example.com,api.example.com \
  --global

# 6. Create Target HTTPS Proxy & Global Forwarding Rule (Port 443)
gcloud compute target-https-proxies create cloud-run-demo-lb-target-proxy \
  --url-map=cloud-run-demo-lb \
  --ssl-certificates=app-ssl-cert \
  --global

gcloud compute forwarding-rules create front-end-of-lb \
  --load-balancing-scheme=EXTERNAL_MANAGED \
  --network-tier=PREMIUM \
  --address=app-lb-ip \
  --global \
  --target-https-proxy=cloud-run-demo-lb-target-proxy \
  --ports=443
```

#### How the Load Balancer Chain Works

```text
User Browser
  │  https://api.example.com:443  (resolves to app-lb-ip: <LB_STATIC_IP>)
  ▼
1. Global Forwarding Rule (front-end-of-lb)               ──▶ listens on static IP:443
  ▼                                                           (+ front-end-of-lb-forwarding-rule :80 -> 301 HTTPS redirect)
2. Target HTTPS Proxy (cloud-run-demo-lb-target-proxy)    ──▶ decrypts TLS using app-ssl-cert
  ▼
3. URL Map (cloud-run-demo-lb)                            ──▶ routes app.* vs api.* via Host header
  ▼
4. Backend Service (cb-demo-frontend-bs / cb-demo-backend-bs) ──▶ attaches policies (Cloud Armor, Cloud CDN, logs)
  ▼
5. Serverless NEG (cb-demo-frontend-neg / cb-demo-backend-neg) ──▶ regional bridge in asia-south1
  ▼
6. Cloud Run Service (nextjs-frontend / express-backend)
```

* **Global Forwarding Rule (`front-end-of-lb`) — Public Listener:**
  * Binds your static IP (`app-lb-ip`: `<LB_STATIC_IP>`) on TCP port `443` to `cloud-run-demo-lb-target-proxy` (with `front-end-of-lb-forwarding-rule` on `:80` redirecting HTTP → HTTPS via `front-end-of-lb-redirect`).
  * `--network-tier=PREMIUM` routes traffic onto Google's global fiber at the edge POP closest to the user, then straight to `asia-south1`.
  * Without a Forwarding Rule, `app-lb-ip` is just an unused reserved IP address.
* **Target HTTPS Proxy (`cloud-run-demo-lb-target-proxy`) — TLS Terminator & Dispatcher:**
  * Decrypts HTTPS using `app-ssl-cert` (so your containers only receive plain internal HTTP from Google's edge and never manage SSL certs themselves).
  * Hands the request to `cloud-run-demo-lb` so GCP can inspect the `Host` header (`app.example.com` vs `api.example.com`) and route to `cb-demo-frontend-bs` or `cb-demo-backend-bs`.
  * *(Important: Google-managed SSL certificates like `app-ssl-cert` stay in `PROVISIONING` until attached to a Target HTTPS Proxy with an active Forwarding Rule on port `443`.)*
* **Serverless NEG (`cb-demo-frontend-neg` / `cb-demo-backend-neg`) — Cloud Run Bridge:**
  * **One NEG per Cloud Run service:** `cb-demo-frontend-neg` points to `nextjs-frontend`, and `cb-demo-backend-neg` points to `express-backend`.
  * **Regional resource:** Even though the Load Balancer (`cb-demo-*-bs`, URL map, SSL cert, IP) is **global**, the Serverless NEG is created in the same region as your Cloud Run service (`--region=asia-south1`).
  * **Why Backend Service + NEG are separate:** The **NEG** identifies *where* the Cloud Run service lives, while the **Backend Service** attaches policies to it (Cloud Armor WAF, Cloud CDN, or logging).

### Step 3: Configure DNS & Verify SSL

1. In your DNS provider (e.g., Cloudflare DNS set to **DNS-only** during initial SSL provisioning, Route 53, or Cloud DNS), create **`A` records** for both `app.domain.com` and `api.domain.com` pointing to the static IP from `app-lb-ip`.
2. Wait 10–30 minutes for Google-managed SSL certificate provisioning (`STATUS: ACTIVE`):
   ```bash
   gcloud compute ssl-certificates describe app-ssl-cert --global --format='value(managed.status,managed.domainStatus)'
   ```
3. *(Optional)* Attach a **Cloud Armor** security policy (WAF + rate limiting) to `cb-demo-frontend-bs` and `cb-demo-backend-bs`. *(HTTP `:80` → HTTPS `:443` redirect is active via `front-end-of-lb-forwarding-rule` → `front-end-of-lb-redirect`.)*

---

## 6. Automated CI/CD (Two Separate Cloud Build Pipelines)

Each service has its own `cloudbuild.yaml` and path-filtered trigger so changes to `back-end/` do not rebuild `front-end/` and vice versa.

### Step 1: Grant Cloud Build Service Account Permissions

> [!NOTE]
> Newer GCP projects run Cloud Build using `${PROJECT_NUMBER}-compute@developer.gserviceaccount.com` instead of `${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com`. Set `CB_SA` to whichever service account your project's Cloud Build triggers use.

```bash
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')
# Use "${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" on newer GCP projects if builds run as the Compute default SA
CB_SA="${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"

# 1. Project-level: Deploy and update Cloud Run services (express-backend, nextjs-frontend)
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/run.admin"

# 2. Project-level: Push built Docker images to Artifact Registry
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/artifactregistry.writer"

# 3. SA-level: Allow Cloud Build to attach sa-backend to express-backend revisions
gcloud iam service-accounts add-iam-policy-binding sa-backend@${PROJECT_ID}.iam.gserviceaccount.com \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/iam.serviceAccountUser"

# 4. SA-level: Allow Cloud Build to attach sa-frontend to nextjs-frontend revisions
gcloud iam service-accounts add-iam-policy-binding sa-frontend@${PROJECT_ID}.iam.gserviceaccount.com \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/iam.serviceAccountUser"
```

#### Why Each Permission Is Needed & Why the Scope Differs

| Role | Scope | What It Allows & Why | If Omitted (Failure) |
| :--- | :--- | :--- | :--- |
| **`roles/run.admin`** | **Project** | Lets Cloud Build run `gcloud run deploy`, create revisions, update traffic, and manage Cloud Run IAM/ingress settings. | Deploy step fails with `PERMISSION_DENIED: Permission 'run.services.update' denied`. |
| **`roles/artifactregistry.writer`** | **Project** *(or repo)* | Lets Cloud Build push Docker image layers and tags to `asia-south1-docker.pkg.dev`. | Push step fails with `denied: Permission "artifactregistry.repositories.uploadArtifacts" denied`. |
| **`roles/iam.serviceAccountUser`** | **Specific SA** (`sa-backend`, `sa-frontend`) | Grants `iam.serviceAccounts.actAs` so Cloud Run accepts `--service-account=sa-backend@...` / `sa-frontend@...` during deploy. | Deploy step fails with `PERMISSION_DENIED: The caller does not have permission to act as service account sa-backend@...`. |

* **Why Project-level for `run.admin` & `artifactregistry.writer`:** Cloud Build manages multiple Cloud Run services (`express-backend`, `nextjs-frontend`) and pushes multiple images (`backend`, `frontend`) within the same project. *(Optionally, `artifactregistry.writer` can be narrowed to the `app-images` repo only.)*
* **Why Service-Account-level for `iam.serviceAccountUser` (Least Privilege):** Granting `iam.serviceAccountUser` at the **project level** would let Cloud Build impersonate **every** service account in your entire GCP project (including admin or compute SAs), creating a privilege-escalation risk. Binding it directly on `sa-backend` and `sa-frontend` restricts Cloud Build to attaching **only** those two runtime identities.

### Step 2: Create Two Path-Filtered Triggers

#### Connect GitHub to Cloud Build (Required First)

`gcloud builds triggers create github` only works **after** GitHub is connected to Cloud Build in your GCP project:

1. Open **GCP Console → Cloud Build → Triggers** (make sure region is **`asia-south1`**).
2. Click **Connect repository** → choose **GitHub (Cloud Build GitHub App)** → authorize & select `<OWNER>/<REPO>`.

#### Create the Triggers

Create two Cloud Build triggers (via Console or `gcloud builds triggers create github`) pointing to the same repository on `main`:

| Trigger Name | Build Config File | Included Files Filter |
| :--- | :--- | :--- |
| `deploy-backend` | `back-end/cloudbuild.yaml` | `back-end/**` |
| `frontend-ciicd` | `front-end/cloudbuild.yaml` | `front-end/**` |

```bash
# Example trigger creation (replace OWNER/REPO with your connected repository)
gcloud builds triggers create github \
  --name="deploy-backend" \
  --repo-owner="OWNER" \
  --repo-name="REPO" \
  --branch-pattern="^main$" \
  --included-files="back-end/**" \
  --build-config="back-end/cloudbuild.yaml" \
  --region=$REGION

gcloud builds triggers create github \
  --name="frontend-ciicd" \
  --repo-owner="OWNER" \
  --repo-name="REPO" \
  --branch-pattern="^main$" \
  --included-files="front-end/**" \
  --build-config="front-end/cloudbuild.yaml" \
  --region=$REGION
```

#### Why GitHub App Triggers Instead of Raw Webhook Triggers

Cloud Build supports raw webhook triggers (`gcloud builds triggers create webhook`), **but GitHub App triggers are preferred here** because webhook triggers have three drawbacks:

1. **No automatic repo checkout (`$COMMIT_SHA` & source):** A webhook trigger only executes build steps—it does **not** automatically clone your repo or populate `$COMMIT_SHA` for `backend:$COMMIT_SHA` / `frontend:$COMMIT_SHA` tags. You would need a manual `git clone` step (and a GitHub token/SSH key in Secret Manager for private repos).
2. **No simple `--included-files` path filter:** Native `back-end/**` vs `front-end/**` filtering requires a connected Git repository; raw webhooks require custom CEL payload filters or upstream filtering.
3. **No GitHub commit status checks:** GitHub will not show Cloud Build pass/fail badges on commits or pull requests.

*(If installing the Cloud Build GitHub App is not possible on your org/repo, use **GitHub Actions** with `paths: ['back-end/**']` / `['front-end/**']` to invoke `gcloud builds submit --config=...` or trigger a Cloud Build webhook.)*

### Step 3: `back-end/cloudbuild.yaml`

*(Preserves `ALLOWED_ORIGIN`, probes, and scaling settings; enforces `--ingress=internal-and-cloud-load-balancing` and `--update-secrets` on every deploy.)*

```yaml
substitutions:
  _REGION: asia-south1
  _REPO: app-images
  _SERVICE: express-backend
  _BUCKET: your-gcs-bucket

steps:
  - name: 'gcr.io/cloud-builders/docker'
    id: 'build-backend'
    args:
      - 'build'
      - '-t'
      - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/backend:$COMMIT_SHA'
      - './back-end'

  - name: 'gcr.io/cloud-builders/docker'
    id: 'push-backend'
    waitFor: ['build-backend']
    args:
      - 'push'
      - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/backend:$COMMIT_SHA'

  - name: 'gcr.io/google.com/cloudsdktool/cloud-sdk'
    id: 'deploy-backend'
    waitFor: ['push-backend']
    entrypoint: gcloud
    args:
      - 'run'
      - 'deploy'
      - '${_SERVICE}'
      - '--image=${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/backend:$COMMIT_SHA'
      - '--region=${_REGION}'
      - '--service-account=sa-backend@$PROJECT_ID.iam.gserviceaccount.com'
      - '--update-secrets=MONGO_URI=Private-Mongo-URI:latest'
      - '--update-env-vars=GCS_BUCKET=${_BUCKET}'
      - '--ingress=internal-and-cloud-load-balancing'
      - '--allow-unauthenticated'
      - '--network=cloud-run-demo-vpc'
      - '--subnet=cloud-run-subnet'
      - '--vpc-egress=all-traffic'

images:
  - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/backend:$COMMIT_SHA'

options:
  logging: CLOUD_LOGGING_ONLY
```

### Step 4: `front-end/cloudbuild.yaml`

*(Preserves `NEXT_PUBLIC_API_URL` and health probes configured during initial deployment; enforces `--ingress=internal-and-cloud-load-balancing`.)*

```yaml
substitutions:
  _REGION: asia-south1
  _REPO: app-images
  _SERVICE: nextjs-frontend

steps:
  - name: 'gcr.io/cloud-builders/docker'
    id: 'build-frontend'
    args:
      - 'build'
      - '-t'
      - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/frontend:$COMMIT_SHA'
      - './front-end'

  - name: 'gcr.io/cloud-builders/docker'
    id: 'push-frontend'
    waitFor: ['build-frontend']
    args:
      - 'push'
      - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/frontend:$COMMIT_SHA'

  - name: 'gcr.io/google.com/cloudsdktool/cloud-sdk'
    id: 'deploy-frontend'
    waitFor: ['push-frontend']
    entrypoint: gcloud
    args:
      - 'run'
      - 'deploy'
      - '${_SERVICE}'
      - '--image=${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/frontend:$COMMIT_SHA'
      - '--region=${_REGION}'
      - '--service-account=sa-frontend@$PROJECT_ID.iam.gserviceaccount.com'
      - '--ingress=internal-and-cloud-load-balancing'
      - '--allow-unauthenticated'

images:
  - '${_REGION}-docker.pkg.dev/$PROJECT_ID/${_REPO}/frontend:$COMMIT_SHA'

options:
  logging: CLOUD_LOGGING_ONLY
```

---

## 7. Production Security & Architecture Verification

* **Load-Balancer-Only Ingress:** `--ingress=internal-and-cloud-load-balancing` blocks direct access to raw `*.run.app` URLs so all traffic flows through the Global Load Balancer (where Cloud Armor WAF/rate limiting can be attached).
* **CORS Isolation (Browser Layer):** `express-backend` restricts cross-origin browser requests to `ALLOWED_ORIGIN` (`https://app.domain.com`) while handling `OPTIONS` preflight requests.
* **Future Auth Readiness:** JWT middleware can be added to `express-backend` cleanly later to protect endpoints against non-browser clients.
* **No Static Credentials:** `MONGO_URI` is injected from Secret Manager into `sa-backend` only; zero `.env` files or secrets exist in container images.
* **Non-Root Runtime:** Both containers run as `USER node` with `.dockerignore` stripping sensitive local files.
* **Independent Deployments:** `back-end/cloudbuild.yaml` and `front-end/cloudbuild.yaml` with `includedFiles` filters decouple build/release lifecycles.
* **Health & Self-Healing:** Cloud Run startup and liveness probes continuously verify `/healthz` and `/api/healthz`.
* **Immutable Rollbacks:** Every Cloud Build deployment tags images with `$COMMIT_SHA`, enabling one-click traffic rollback in Cloud Run Revisions.
