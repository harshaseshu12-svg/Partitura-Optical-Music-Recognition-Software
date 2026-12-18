# homr Cloud Run Microservice

Containerized FastAPI service wrapping [`liebharc/homr`](https://github.com/liebharc/homr) so your Partitura OMR AI Studio app can transcribe sliced Partifi instrument strips (or full images/PDFs) into standard `.musicxml`.

## 1. Deploy to Google Cloud Run

From the `homr-service/` directory, run:

```bash
gcloud run deploy homr-omr \
  --source . \
  --region us-central1 \
  --memory 4Gi \
  --cpu 2 \
  --timeout 300 \
  --concurrency 1 \
  --allow-unauthenticated
```

> **Optional shared-secret protection:** Add `--set-env-vars HOMR_API_TOKEN=your-strong-random-token` to lock `/transcribe` behind a Bearer token, then set the matching `HOMR_API_TOKEN` secret in AI Studio.

Cloud Build will run `homr --init` during the Docker build so all model weights are baked into the container image rather than downloaded on every cold start.

## 2. Connect to Your AI Studio App

1. Copy the Service URL printed by `gcloud run deploy` (for example: `https://homr-omr-xxxxxxxxxx-uc.a.run.app`).
2. In AI Studio, open **Settings → Secrets** and add:
   - `HOMR_SERVICE_URL` = your Cloud Run Service URL
   - `HOMR_API_TOKEN` = *(optional, only if you set it on Cloud Run)*
3. Open **04. Edit Partifi Strips** in the app and click **Transcribe Strip** or **Transcribe Part with homr**.

## 3. Quick Smoke Test

```bash
# Check service health
curl https://YOUR_CLOUD_RUN_URL/health

# Transcribe a sheet music image directly to MusicXML
curl -X POST https://YOUR_CLOUD_RUN_URL/transcribe \
  -F "file=@sheet_music.png" \
  -o output.musicxml
```
