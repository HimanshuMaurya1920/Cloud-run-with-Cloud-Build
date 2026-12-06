# Cloud NAT Static Outbound IP & External Egress Plan (`asia-south1` / Mumbai)

Step-by-step setup and verification for routing `express-backend`'s external internet calls through a **dedicated static IP (`<NAT_STATIC_IP>`)** via **Cloud Router + Cloud NAT**—while keeping MongoDB Atlas and Google Cloud Storage traffic off Cloud NAT (`$0/GiB` NAT fee).

> [!NOTE]
> The `GET /api/egress-ip` endpoint (`api.ipify.org`) and **Check Outbound IP** button are a **demo** proving fixed outbound IP routing. In production, the exact same static IP + Secret Manager pattern protects external LLM/vendor API integrations (e.g., OpenAI, Anthropic Claude, payment webhooks) against **API key leaks**.

---

## 1. Architecture Overview

```text
[Cloud Run: express-backend]
  │  Direct VPC Egress (--vpc-egress=all-traffic)
  │  Network: cloud-run-demo-vpc | Subnet: cloud-run-subnet (10.10.0.0/24)
  ▼
┌────────────────────────────────────────────────────────────────────────┐
│ cloud-run-demo-vpc (asia-south1)                                       │
│                                                                        │
│  ├── MongoDB Atlas (192.168.0.0/16)                                    │
│  │     └──▶ VPC Peering (peering-coonection-to-mongo)  [$0 NAT fee]    │
│  │                                                                     │
│  ├── Google APIs (GCS, Secret Manager, IAM signBlob)                   │
│  │     └──▶ Private Google Access (cloud-run-subnet)   [$0 NAT fee]    │
│  │                                                                     │
│  └── External Internet (Demo: api.ipify.org | Prod: OpenAI / Claude)   │
│        └──▶ Cloud Router (cloud-run-demo-router)                       │
│               └──▶ Cloud NAT (cloud-run-demo-nat)                      │
│                      └──▶ Static IP: nat-static-ip (<NAT_STATIC_IP>)       │
└────────────────────────────────────────────────────────────────────────┘
```

### Cost Efficiency of This Split
* **MongoDB Atlas queries:** Traverse VPC Peering—never hit Cloud NAT (`$0/GiB` NAT fee).
* **GCS / Secret Manager / IAM calls:** Traverse Private Google Access—never hit Cloud NAT (`$0/GiB` NAT fee).
* **Only non-Google external calls** (demo IP check, future OpenAI/Claude calls) pass through Cloud NAT (`~$0.005/hr` for static IP in use, `~$0.0014/hr` per active instance, `$0.045/GiB` processed).

---

## 2. Step-by-Step GCP Infrastructure Setup

### Step 1: Reserve a Regional Static IP (`nat-static-ip`)
```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"

gcloud config set project $PROJECT_ID

gcloud compute addresses create nat-static-ip \
  --region=${REGION}

gcloud compute addresses describe nat-static-ip \
  --region=${REGION} \
  --format='value(address)'
# Observed IP: <NAT_STATIC_IP>
```

### Step 2: Create Cloud Router (`cloud-run-demo-router`)
* **Console:** Network Connectivity → Cloud Routers → Create router (`VPC network`, Name `cloud-run-demo-router`, Network `cloud-run-demo-vpc`, Region `asia-south1`, Advertised routes `Default`).
* **CLI equivalent:**
```bash
gcloud compute routers create cloud-run-demo-router \
  --network=cloud-run-demo-vpc \
  --region=${REGION}
```
*(Note: "Advertised routes" only applies to BGP sessions over Cloud VPN / Interconnect; keeping the default has no effect on Cloud NAT.)*

### Step 3: Create Public Cloud NAT Gateway (`cloud-run-demo-nat`)
* **Console:** Network Services → Cloud NAT → Create Cloud NAT gateway:
  * **Gateway name:** `cloud-run-demo-nat`
  * **NAT type:** `Public`
  * **Network / Region / Router:** `cloud-run-demo-vpc` / `asia-south1` / `cloud-run-demo-router`
  * **Source endpoint type:** `VM instances, GKE nodes, serverless` (`IPv4 subnet ranges`, `Primary and secondary ranges for all subnets`)
  * **Cloud NAT IP addresses:** **`Manual`** → `nat-static-ip (<NAT_STATIC_IP>)` *(Network Service Tier: `Premium`)*
* **CLI equivalent:**
```bash
gcloud compute routers nats create cloud-run-demo-nat \
  --router=cloud-run-demo-router \
  --region=${REGION} \
  --nat-all-subnet-ip-ranges \
  --nat-external-ip-pool=nat-static-ip
```

### Step 4: Route All Egress Through `cloud-run-demo-vpc`
* Update live `express-backend` and keep `--vpc-egress=all-traffic` in [back-end/cloudbuild.yaml](./back-end/cloudbuild.yaml#L39):
```bash
gcloud run services update express-backend \
  --region=${REGION} \
  --vpc-egress=all-traffic
```

---

## 3. Demo Verification (`GET /api/egress-ip`)

The demo endpoint in [back-end/src/index.js](./back-end/src/index.js#L86-L106) and **Check Outbound IP** button in [ItemsCrud.js](./front-end/src/components/ItemsCrud.js#L229-L263) prove outbound routing end-to-end:

1. **Before Cloud NAT (`--vpc-egress=all-traffic` without NAT):**
   * Calling `https://api.example.com/api/egress-ip` timed out with `504` (`External request timed out (no Cloud NAT outbound route)`), proving no internet traffic can bypass `cloud-run-demo-vpc`.
   * MongoDB Atlas (`/healthz`) and GCS signed URLs continued working privately.
2. **After Cloud NAT (`cloud-run-demo-nat` → `<NAT_STATIC_IP>`):**
   ```bash
   curl https://api.example.com/api/egress-ip
   ```
   Returns `{"outboundIp":"<NAT_STATIC_IP>","provider":"api.ipify.org"}` consistently across cold starts and new Cloud Run revisions.

---

## 4. Securing Production Against API Key Leaks (Future LLM / Vendor Calls)

While `/api/egress-ip` is a demo, this exact architecture hardens future production integrations (OpenAI, Anthropic Claude, payment gateways, partner APIs) against credential leaks:

```text
Attacker with leaked API key (from random IP) ──▶ Vendor API (IP Allowlist: <NAT_STATIC_IP> ONLY) ──▶ 403 Blocked
express-backend ──▶ Cloud NAT (<NAT_STATIC_IP>)     ──▶ Vendor API (IP Allowlist: <NAT_STATIC_IP> ONLY) ──▶ 200 Allowed
```

### Defense-in-Depth Checklist for Future Keys
1. **IP Allowlist at the External Provider / Key Settings:**
   * Whitelist **only `<NAT_STATIC_IP>`** in the vendor's dashboard or API key restrictions. Even if an API key is accidentally leaked, requests from any other IP are rejected at the vendor's edge.
2. **Store Keys in Secret Manager with Per-Secret IAM:**
   * Create a dedicated secret (e.g., `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) and bind `roles/secretmanager.secretAccessor` **per-secret to `sa-backend` only** (matching `Private-Mongo-URI`).
   * Never store external API keys in `front-end/`, `NEXT_PUBLIC_*` env vars, `.env` in Git, or Docker images.
3. **Server-Side Execution Only:**
   * Always call external LLM/vendor APIs from `express-backend` (never directly from the user's browser) so both the secret key and the static NAT IP stay behind your backend.
4. **Strict Egress & CORS Controls:**
   * Keep `--vpc-egress=all-traffic` enforced in `back-end/cloudbuild.yaml` so no revision can silently revert to ephemeral Cloud Run IPs.
   * For Google's own Gemini models in production on GCP, prefer **Vertex AI** (`sa-backend` + `roles/aiplatform.user`) over static API keys—it authenticates via IAM and travels over Private Google Access (`$0` NAT cost).

