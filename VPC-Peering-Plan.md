# GCP + MongoDB Atlas VPC Peering & Private Networking Plan (`asia-south1` / Mumbai)

A complete step-by-step plan to make `express-backend` ↔ MongoDB Atlas traffic **100% private** over **GCP VPC Peering** with **Direct VPC Egress**—eliminating `0.0.0.0/0` from Atlas, avoiding Cloud NAT `$0.045/GiB` charges on DB traffic, and using a least-privilege MongoDB user.

---

## 1. Architecture Overview

```text
[Global LB] ──▶ [Cloud Run: express-backend]
                  │  Direct VPC Egress
                  │  --network=cloud-run-demo-vpc --subnet=cloud-run-subnet
                  │  --vpc-egress=private-ranges-only
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Custom VPC: cloud-run-demo-vpc (Custom Subnet Mode, asia-south1)   │
│  └── Subnet: cloud-run-subnet (10.10.0.0/24, Private Google Access)│
│        │                                                           │
│        ├── Private IPs (192.168.0.0/16)                            │
│        │     └──▶ VPC Peering (peering-coonection-to-mongo, ACTIVE)│
│        │            └──▶ MongoDB Atlas M10+ VPC (asia-south1)      │
│        │                 • IP Access List: 10.10.0.0/24 ONLY       │
│        │                 • Secret: Private-Mongo-URI (per-secret)  │
│        │                 • User: app_user (readWrite@appdb ONLY)   │
│        │                                                           │
│        └── [Future Phase] Public APIs (OpenAI / Claude)            │
│              Switch to --vpc-egress=all-traffic + Cloud NAT        │
│              (DB traffic STILL stays on Peering = $0/GiB NAT fee)  │
└────────────────────────────────────────────────────────────────────┘
```

### Key Cost & Security Highlights
* **Direct VPC Egress (`$0/hr` connector cost):** Injects Cloud Run directly into `cloud-run-subnet` (no Serverless VPC Access VMs needed) and supports 1-hop VPC Peering natively.
* **`--vpc-egress=private-ranges-only` (Phase 1):** Only private/peered IP ranges (MongoDB Atlas) traverse `cloud-run-demo-vpc`; outbound internet traffic uses Cloud Run's normal egress (**\$0 Cloud NAT cost**).
* **CIDR Isolation:** `cloud-run-subnet` uses `10.10.0.0/24` (256 IPs; Google requires at least `/26` for Direct VPC Egress) and Atlas uses `192.168.0.0/16` (zero overlap).
* **Per-Secret Least Privilege:** `sa-backend` only has `roles/secretmanager.secretAccessor` bound directly on `Private-Mongo-URI` (not project-wide), and `app_user` only has `readWrite` on a single database (`appdb`).

---

## 2. Step 1: Upgrade MongoDB Atlas to `M10+` & Create Least-Privilege DB User

> [!IMPORTANT]
> MongoDB Atlas VPC Peering is **only supported on Dedicated clusters (`M10` or higher)**. `M0` (Free) and `Flex` clusters cannot create VPC peering connections.

### A. Upgrade / Deploy Cluster in `asia-south1`
1. Open **MongoDB Atlas → Database → Clusters**.
2. Click **Edit Configuration** on your cluster (or create a new cluster):
   * **Cloud Provider:** Google Cloud (`GCP`)
   * **Region:** Mumbai (`asia-south1`)
   * **Cluster Tier:** **`M10`** (minimum required for VPC Peering)
3. Wait for the cluster modification to finish.

### B. Create a Least-Privilege Database User (`app_user`)
Avoid using admin or `readWriteAnyDatabase` users in production. Create a scoped application user:

1. Go to **Security → Database Access → Add New Database User**.
2. **Authentication Method:** Password (SCRAM).
3. **Username:** `app_user` (or create a fresh `app_prod_user` and rotate away from any admin user).
4. **Password:** Click **Autogenerate Secure Password** (avoid unescaped special characters like `@`, `:`, `/`, `?`, `#`, or URL-encode them if present).
5. **Database User Privileges → Specific Privileges → Add Specific Privilege:**
   * **Role:** `readWrite`
   * **Database:** `appdb` *(or your exact database name in `MONGO_URI`)*
   * **Collection:** *(leave blank to cover collections in `appdb` only)*
6. **Do NOT grant:** `atlasAdmin`, `readWriteAnyDatabase`, `dbAdminAnyDatabase`, or `clusterMonitor`.
7. *(Optional hardening)* Under **Restrict Access to Specific Clusters**, select only your production `M10` cluster, then click **Add User**.

---

## 3. Step 2: Create Custom VPC, Subnet & Firewall Rules in GCP

Run these commands locally with `gcloud` authenticated:

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"

gcloud config set project $PROJECT_ID

# 1. Create custom-mode VPC (avoids auto-created subnets colliding with Atlas CIDRs)
gcloud compute networks create cloud-run-demo-vpc \
  --subnet-mode=custom

# 2. Create Cloud Run subnet (/24 = 256 IPs; minimum /26 required for Direct VPC Egress)
# Enables Private Google Access so GCP API traffic stays internal
gcloud compute networks subnets create cloud-run-subnet \
  --network=cloud-run-demo-vpc \
  --region=${REGION} \
  --range=10.10.0.0/24 \
  --enable-private-ip-google-access

# 3. Firewall: Allow egress from Cloud Run subnet to Atlas VPC CIDR on MongoDB port 27017
gcloud compute firewall-rules create allow-run-to-atlas-mongo \
  --network=cloud-run-demo-vpc \
  --direction=EGRESS \
  --priority=1000 \
  --action=ALLOW \
  --rules=tcp:27017 \
  --destination-ranges=192.168.0.0/16
```

*(Note: GCP allows egress by default unless a deny-all egress rule is added. The explicit rule above documents and prioritizes port `27017` traffic to Atlas; keep default ingress deny on `cloud-run-demo-vpc` so no external VM/internet traffic can enter `cloud-run-subnet`.)*

---

## 4. Step 3: Establish Bidirectional VPC Peering (`cloud-run-demo-vpc` ↔ MongoDB Atlas)

VPC Peering requires initiation on **Atlas** followed by acceptance on **GCP**:

### A. Initiate Peering in MongoDB Atlas UI
1. In **MongoDB Atlas**, go to **Network Access → Peering → Add Peering Connection**.
2. Choose **Google Cloud Platform** → **Next**.
3. Fill in:
   * **GCP Project ID:** `your-gcp-project-id`
   * **VPC Name:** `cloud-run-demo-vpc`
   * **Atlas CIDR Block:** e.g. `192.168.248.0/21` *(inside `192.168.0.0/16`, non-overlapping with `10.10.0.0/24`)*
4. Click **Initiate Peering**.
5. Atlas displays two values you need for the GCP side—copy both:
   * **Atlas GCP Project ID** (`<ATLAS_GCP_PROJECT_ID>`)
   * **Atlas VPC Name** (`<ATLAS_VPC_NAME>`, e.g. `mongodb-atlas-...`)

### B. Accept Peering in GCP (`gcloud`)
Replace `<ATLAS_GCP_PROJECT_ID>` and `<ATLAS_VPC_NAME>` with the values from Atlas:

```bash
gcloud compute networks peerings create peering-coonection-to-mongo \
  --network=cloud-run-demo-vpc \
  --peer-project=<ATLAS_GCP_PROJECT_ID> \
  --peer-network=<ATLAS_VPC_NAME>
```

### C. Verify Peering Status Is `ACTIVE`
```bash
gcloud compute networks peerings list --network=cloud-run-demo-vpc
```
Wait until **GCP Peering Status** shows `ACTIVE` and **MongoDB Atlas → Network Access → Peering** status changes from `Waiting for Approval` to **`Available`** (takes ~1–2 minutes).

---

## 5. Step 4: Lock Down MongoDB Atlas IP Access List

1. In **MongoDB Atlas → Network Access → IP Access List**, click **Add IP Address**.
2. Add your Cloud Run subnet CIDR:
   * **Access List Entry:** `10.10.0.0/24`
   * **Comment:** `GCP Cloud Run Direct VPC Egress (asia-south1)`
3. Confirm and wait until status is **Active**.
4. **Do NOT delete `0.0.0.0/0` yet** until Step 6 succeeds—delete `0.0.0.0/0` right after verifying the peered connection works (Step 7) so you have zero downtime!

---

## 6. Step 5: Create `Private-Mongo-URI` Secret & Grant Per-Secret IAM

On GCP, VPC Peering uses a dedicated **private peering connection string** provided by Atlas (its DNS records resolve directly to private `192.168.x.x` IPs inside the peered VPC):

1. In **MongoDB Atlas → Database → Clusters**, click **Connect** on your `M10` cluster.
2. Select **Drivers** (Node.js) and switch the connection type / network option to **Private IP / VPC Peering** *(you'll see a peering hostname like `...-pri.xxxxx.mongodb.net` or `...p1gcp.mongodb.net`)*.
3. Copy the `mongodb+srv://` URI, plug in your least-privilege `app_user` credentials and database `/appdb`:
   ```text
   mongodb+srv://app_user:<URL_ENCODED_PASSWORD>@cluster0-pri.xxxxx.mongodb.net/appdb?retryWrites=true&w=majority
   ```
4. Create `Private-Mongo-URI` in Secret Manager and grant `roles/secretmanager.secretAccessor` **strictly on this secret** (per-secret access rather than project-wide):
   ```bash
   read -rs -p "Private MONGO_URI: " PRIVATE_MONGO_URI && \
     printf '%s' "$PRIVATE_MONGO_URI" | gcloud secrets create Private-Mongo-URI --data-file=- && \
     unset PRIVATE_MONGO_URI

   # Per-secret IAM binding: ONLY sa-backend can read Private-Mongo-URI
   gcloud secrets add-iam-policy-binding Private-Mongo-URI \
     --member="serviceAccount:sa-backend@${PROJECT_ID}.iam.gserviceaccount.com" \
     --role="roles/secretmanager.secretAccessor"
   ```

---

## 7. Step 6: Attach Direct VPC Egress to `express-backend` & Sync CI/CD

### A. Update Live `express-backend` Service on Cloud Run
```bash
gcloud run services update express-backend \
  --region=${REGION} \
  --network=cloud-run-demo-vpc \
  --subnet=cloud-run-subnet \
  --vpc-egress=private-ranges-only \
  --update-secrets=MONGO_URI=Private-Mongo-URI:latest
```

### B. Keep `back-end/cloudbuild.yaml` in Sync
Ensure the `deploy-backend` step in `back-end/cloudbuild.yaml` includes these flags so automated CI/CD deploys preserve the private secret and Direct VPC Egress:

```yaml
      - '--update-secrets=MONGO_URI=Private-Mongo-URI:latest'
      - '--update-env-vars=GCS_BUCKET=your-gcs-bucket'
      - '--network=cloud-run-demo-vpc'
      - '--subnet=cloud-run-subnet'
      - '--vpc-egress=all-traffic'
```

---

## 8. Step 7: Verify Private Connectivity & Remove `0.0.0.0/0`

1. **Check live health endpoint through the Load Balancer:**
   ```bash
   curl https://api.example.com/healthz
   ```
   Expected: `{"status":"ok","db":"connected"}`

2. **Verify Cloud Run logs show clean connection on the new revision:**
   ```bash
   gcloud logging read \
     'resource.type="cloud_run_revision" AND resource.labels.service_name="express-backend" AND textPayload:"Connected to MongoDB"' \
     --limit=5 \
     --format='value(timestamp,resource.labels.revision_name,textPayload)'
   ```

3. **Remove `0.0.0.0/0` in MongoDB Atlas:**
   * Go to **MongoDB Atlas → Network Access → IP Access List** and **Delete `0.0.0.0/0`**, leaving **only `10.10.0.0/24`**.
   * Re-test `curl https://api.example.com/healthz` and test creating/reading an item on `https://app.example.com`.

4. **Confirm public internet access to Atlas is now blocked:**
   * Trying to connect from your local machine (outside `cloud-run-demo-vpc`) using `mongosh` or local `back-end` with the peering URI will fail/timeout—confirming only `express-backend` inside `cloud-run-demo-vpc` can reach MongoDB.
   * *(Tip: For local development going forward, use a local MongoDB Docker container or a separate dev `M0` cluster in `back-end/.env`.)*

---

## 9. Phase 2 (Implemented): Cloud NAT + Static IP for External APIs (OpenAI / Claude)

When routing all egress through `cloud-run-demo-vpc` (`--vpc-egress=all-traffic`), a dedicated **Cloud Router + Cloud NAT (`<NAT_STATIC_IP>`)** handles external internet calls (see [CloudNAT-Egress-Plan.md](./CloudNAT-Egress-Plan.md)):

```bash
# 1. Reserve a static regional external IP for outbound NAT
gcloud compute addresses create nat-static-ip \
  --region=${REGION}

gcloud compute addresses describe nat-static-ip \
  --region=${REGION} \
  --format='value(address)'

# 2. Create Cloud Router & Cloud NAT on cloud-run-demo-vpc
gcloud compute routers create cloud-run-demo-router \
  --network=cloud-run-demo-vpc \
  --region=${REGION}

gcloud compute routers nats create cloud-run-demo-nat \
  --router=cloud-run-demo-router \
  --region=${REGION} \
  --nat-all-subnet-ip-ranges \
  --nat-external-ip-pool=nat-static-ip

# 3. Route ALL outbound Cloud Run egress through cloud-run-demo-vpc
gcloud run services update express-backend \
  --region=${REGION} \
  --vpc-egress=all-traffic
```

### How Traffic Routes After Enabling Phase 2
* **MongoDB Atlas (`192.168.0.0/16`):** Still traverses **VPC Peering** privately (**$0/GiB Cloud NAT fee**).
* **Google APIs (Secret Manager / Logging):** Uses **Private Google Access** on `cloud-run-subnet` (**$0/GiB Cloud NAT fee**).
* **OpenAI / Claude / External Internet APIs:** Exits via **Cloud NAT (`nat-static-ip`)** with your whitelisted static IP (only this traffic pays Cloud NAT's `$0.045/GiB` fee).
*(Remember to also update `--vpc-egress=all-traffic` in `back-end/cloudbuild.yaml` when enabling Phase 2.)*

