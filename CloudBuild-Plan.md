# Cloud Build CI/CD Plan (`asia-south1` / Mumbai)

A dedicated, end-to-end plan for automating builds and deployments of `back-end/` (`express-backend`) and `front-end/` (`nextjs-frontend`) to Cloud Run via two independent, path-filtered Cloud Build pipelines.

---

## 1. CI/CD Architecture Overview

```text
Git Push to main (HimanshuMaurya1920/Cloud-run-with-Cloud-Build)
       │
       ├── changed: back-end/** ──▶ Trigger: deploy-backend (asia-south1)
       │                               └─▶ back-end/cloudbuild.yaml
       │                                     ├─ 1. docker build ./back-end
       │                                     ├─ 2. docker push  .../backend:$COMMIT_SHA
       │                                     └─ 3. gcloud run deploy express-backend
       │
       ├── changed: front-end/** ─▶ Trigger: deploy-frontend (asia-south1)
       │                               └─▶ front-end/cloudbuild.yaml
       │                                     ├─ 1. docker build ./front-end
       │                                     ├─ 2. docker push  .../frontend:$COMMIT_SHA
       │                                     └─ 3. gcloud run deploy nextjs-frontend
       │
       └── changed: *.md / .gitignore ──▶ Skipped (neither trigger fires)
```

### Design Principles
* **Independent Pipelines:** Each service owns its `cloudbuild.yaml` (`back-end/cloudbuild.yaml` and `front-end/cloudbuild.yaml`). Editing `front-end/` never rebuilds `express-backend`, and vice versa.
* **Preserve Runtime Config:** Both pipelines omit `--set-env-vars` and probe flags on CI deploys so existing `ALLOWED_ORIGIN`, `NEXT_PUBLIC_API_URL`, startup/liveness probes, and scaling limits stay intact across releases.
* **LB-Only Ingress Enforced:** Every deploy explicitly passes `--ingress=internal-and-cloud-load-balancing` so automated releases cannot accidentally expose `*.run.app` publicly.
* **Immutable Rollbacks:** Images are tagged with `:$COMMIT_SHA` instead of `:latest`, guaranteeing deterministic revisions and instant traffic rollback.

---

## 2. Step 1: Create Dedicated Cloud Build Service Account

Create a dedicated `sa-cloudbuild` identity instead of reusing the shared Compute Engine default SA:

```bash
export PROJECT_ID="project-79658539-7d9c-4491-ac5"
export REGION="asia-south1"
export PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')

# Create dedicated CI/CD Service Account
gcloud iam service-accounts create sa-cloudbuild \
  --display-name="Cloud Build CI/CD SA"

export CB_SA="sa-cloudbuild@${PROJECT_ID}.iam.gserviceaccount.com"
echo "CB_SA=$CB_SA"
```

---

## 3. Step 2: Grant Least-Privilege IAM Permissions

Run each binding once so Cloud Build can read source archives, write build logs, push Docker images, deploy Cloud Run revisions, and attach `sa-backend` / `sa-frontend`:

```bash
# 1. Project-level: Run Cloud Build jobs and read GCS source archives
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/cloudbuild.builds.builder"

# 2. Project-level: Push built container images to Artifact Registry
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/artifactregistry.writer"

# 3. Project-level: Stream build logs (required with CLOUD_LOGGING_ONLY)
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/logging.logWriter"

# 4. Project-level: Create/update Cloud Run revisions
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/run.admin"

# 5. SA-level: Allow Cloud Build to attach sa-backend to express-backend ONLY
gcloud iam service-accounts add-iam-policy-binding sa-backend@${PROJECT_ID}.iam.gserviceaccount.com \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/iam.serviceAccountUser"

# 6. SA-level: Allow Cloud Build to attach sa-frontend to nextjs-frontend ONLY
gcloud iam service-accounts add-iam-policy-binding sa-frontend@${PROJECT_ID}.iam.gserviceaccount.com \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/iam.serviceAccountUser"

# 7. SA-level: Allow GCP's Cloud Build Service Agent to mint tokens for sa-cloudbuild when triggers fire
gcloud iam service-accounts add-iam-policy-binding ${CB_SA} \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-cloudbuild.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"
```

### Permission Scope Summary

| Role | Scope | Why It Is Needed | If Omitted |
| :--- | :--- | :--- | :--- |
| `roles/cloudbuild.builds.builder` | Project | Executes build steps & accesses build staging storage | Build fails on source resolution / builder init |
| `roles/artifactregistry.writer` | Project *(or repo)* | Pushes Docker layers to `asia-south1-docker.pkg.dev` | `docker push` fails (`uploadArtifacts` denied) |
| `roles/logging.logWriter` | Project | Writes build logs under `logging: CLOUD_LOGGING_ONLY` | Trigger rejects or fails log streaming |
| `roles/run.admin` | Project | Runs `gcloud run deploy` on both services | Deploy fails (`run.services.update` denied) |
| `roles/iam.serviceAccountUser` | `sa-backend`, `sa-frontend` | Grants `actAs` to attach runtime SAs without allowing impersonation of other project SAs | Deploy fails (`actAs` denied on `sa-backend` / `sa-frontend`) |
| `roles/iam.serviceAccountTokenCreator` | `sa-cloudbuild` | Lets Cloud Build's Google-managed Service Agent run triggers as `sa-cloudbuild` | Trigger run fails with token/impersonation permission denied |

---

## 4. Step 3: Push Code & Connect GitHub Repository

### A. Push Both Services to GitHub (`main`)
Ensure `.gitignore` keeps `.env*` and `node_modules/` out of Git:
```bash
git push origin main
```

### B. Connect GitHub in Cloud Build (`asia-south1`)
Cloud Build triggers require an active GitHub connection in the **same region (`asia-south1`)**:

1. Open **GCP Console → Cloud Build → Repositories** (or **Triggers**).
2. Set the region selector at the top to **`asia-south1`**.
3. Connect GitHub (**2nd gen** recommended, or **1st gen** Cloud Build GitHub App) and link **`HimanshuMaurya1920/Cloud-run-with-Cloud-Build`**.

---

## 5. Step 4: Create the Two Path-Filtered Triggers

| Trigger Name | Branch | Included Files | Config File | Target Service |
| :--- | :--- | :--- | :--- | :--- |
| `deploy-backend` | `^main$` | `back-end/**` | `back-end/cloudbuild.yaml` | `express-backend` |
| `deploy-frontend` | `^main$` | `front-end/**` | `front-end/cloudbuild.yaml` | `nextjs-frontend` |

### Option A: Create via GCP Console UI (Recommended)

First ensure your GitHub repo is linked under **Cloud Build → Repositories (2nd gen)** in **`asia-south1`** (if the `Repository` dropdown shows *"No repositories in region asia-south1"*, click **Repositories → 2nd gen → Create host connection → GitHub → Link repository**).

Then go to **Cloud Build → Triggers → Create trigger** and create both triggers using these exact form fields:

1. **Name & Region:**
   * **Name:** `deploy-backend` (and `deploy-frontend` for the second trigger)
   * **Region:** `asia-south1 (Mumbai)`
2. **Event:**
   * Select **`Push to a branch`** *(do not leave it on `Manual invocation`)*
3. **Source:**
   * **Repository service:** `Cloud Build repositories`
   * **Repository generation:** `2nd gen` *(or `1st gen` if you connected via the 1st-gen GitHub App in `asia-south1`)*
   * **Repository:** `HimanshuMaurya1920/Cloud-run-with-Cloud-Build`
   * **Branch:** `^main$`
   * **Included files filter (glob):** `back-end/**` *(for `deploy-backend`)* / `front-end/**` *(for `deploy-frontend`)*
4. **Configuration:**
   * **Type:** `Cloud Build configuration file (YAML or JSON)`
   * **Location:** `Repository`
   * **Cloud Build configuration file location:** `back-end/cloudbuild.yaml` *(for `deploy-backend`)* / `front-end/cloudbuild.yaml` *(for `deploy-frontend`)*
5. **Service account (Required by Org Policy):**
   * Select **`sa-cloudbuild@project-79658539-7d9c-4491-ac5.iam.gserviceaccount.com`**
6. Click **Create**.

### Option B: Create via CLI (If Using a 2nd-Gen Connection)
First list your 2nd-gen connection & repository resource name in `asia-south1`:
```bash
gcloud builds connections list --region=$REGION
gcloud builds repositories list --connection=<CONNECTION_NAME> --region=$REGION
```
Then create both triggers using `--repository=...`:
```bash
REPO_RES="projects/${PROJECT_ID}/locations/${REGION}/connections/<CONNECTION_NAME>/repositories/<REPO_RESOURCE>"

gcloud builds triggers create github \
  --name="deploy-backend" \
  --region=$REGION \
  --repository="${REPO_RES}" \
  --branch-pattern="^main$" \
  --included-files="back-end/**" \
  --build-config="back-end/cloudbuild.yaml" \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}"

gcloud builds triggers create github \
  --name="deploy-frontend" \
  --region=$REGION \
  --repository="${REPO_RES}" \
  --branch-pattern="^main$" \
  --included-files="front-end/**" \
  --build-config="front-end/cloudbuild.yaml" \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${CB_SA}"
```

*(Note: If you connected via **1st-gen** GitHub App in `asia-south1`, replace `--repository="${REPO_RES}"` with `--repo-owner="HimanshuMaurya1920" --repo-name="Cloud-run-with-Cloud-Build"`.)*

---

## 6. Step 5: Pipeline Config Reference

### `back-end/cloudbuild.yaml`
* Builds `./back-end`, pushes `backend:$COMMIT_SHA`, and deploys `express-backend` with `sa-backend`, `--update-secrets=MONGO_URI=MONGO_URI:latest`, `--ingress=internal-and-cloud-load-balancing`, and `--allow-unauthenticated`.
* Uses `options: { logging: CLOUD_LOGGING_ONLY }` (required whenever a trigger specifies a user-managed or Compute Engine service account).

### `front-end/cloudbuild.yaml`
* Builds `./front-end`, pushes `frontend:$COMMIT_SHA`, and deploys `nextjs-frontend` with `sa-frontend`, `--ingress=internal-and-cloud-load-balancing`, and `--allow-unauthenticated`.
* Preserves `NEXT_PUBLIC_API_URL=https://api.himanshu-maurya.in` (read dynamically at SSR request time by `front-end/src/app/page.js`).

---

## 7. Step 6: Test, Monitor & Rollback

### 1. Trigger a Manual Test Run (Before Pushing New Commits)
```bash
gcloud builds triggers run deploy-backend --branch=main --region=$REGION
gcloud builds triggers run deploy-frontend --branch=main --region=$REGION
```

### 2. Watch Build Status & Logs
```bash
gcloud builds list --region=$REGION --limit=10
gcloud builds log <BUILD_ID> --region=$REGION
```

### 3. Verify Deployed Revisions & Live Endpoints
```bash
gcloud run revisions list --service=express-backend --region=$REGION --limit=5
gcloud run revisions list --service=nextjs-frontend --region=$REGION --limit=5

curl https://api.himanshu-maurya.in/healthz
curl https://app.himanshu-maurya.in/api/healthz
```

### 4. Instant Rollback (If a Bad Revision Deploys)
Route 100% of traffic back to the previous healthy Cloud Run revision:
```bash
gcloud run services update-traffic express-backend \
  --region=$REGION \
  --to-revisions=<PREVIOUS_REVISION_NAME>=100
```

