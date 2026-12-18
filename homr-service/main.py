"""FastAPI microservice wrapping liebharc/homr for Google Cloud Run."""

from __future__ import annotations

import hmac
import logging
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import List, Optional

import pypdfium2 as pdfium
from fastapi import FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("homr-service")

ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
ALLOWED_EXTS = ALLOWED_IMAGE_EXTS | {".pdf"}
MAX_FILE_BYTES = int(os.getenv("MAX_FILE_BYTES", str(25 * 1024 * 1024)))  # 25 MiB
MAX_FILES_PER_REQUEST = int(os.getenv("MAX_FILES_PER_REQUEST", "20"))
MAX_PDF_PAGES = int(os.getenv("MAX_PDF_PAGES", "15"))
HOMR_TIMEOUT_SECONDS = int(os.getenv("HOMR_TIMEOUT_SECONDS", "270"))
HOMR_API_TOKEN = os.getenv("HOMR_API_TOKEN", "").strip()
ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv("CORS_ALLOW_ORIGINS", "*").split(",")
    if origin.strip()
]

app = FastAPI(
    title="homr OMR Microservice",
    description="Converts sheet music images and PDFs into MusicXML using liebharc/homr.",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS or ["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


def _verify_auth(authorization: Optional[str]) -> None:
    if not HOMR_API_TOKEN:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token.")
    provided = authorization[len("Bearer ") :].strip()
    if not hmac.compare_digest(provided, HOMR_API_TOKEN):
        raise HTTPException(status_code=403, detail="Invalid Bearer token.")


def _render_pdf_to_pngs(pdf_path: Path, out_dir: Path, start_index: int) -> List[Path]:
    """Render each page of a PDF to a 300-DPI PNG for homr."""
    rendered: List[Path] = []
    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        page_count = min(len(pdf), MAX_PDF_PAGES)
        for i in range(page_count):
            page = pdf[i]
            # Scale ~300 DPI relative to 72pt PDF default
            bitmap = page.render(scale=300 / 72)
            pil_image = bitmap.to_pil()
            out_path = out_dir / f"input_{start_index + i:03d}.png"
            pil_image.save(out_path, format="PNG")
            rendered.append(out_path)
            bitmap.close()
            page.close()
    finally:
        pdf.close()
    return rendered


@app.get("/health")
def health() -> dict:
    homr_bin = shutil.which("homr")
    return {
        "status": "ok",
        "homr_available": bool(homr_bin),
        "auth_enabled": bool(HOMR_API_TOKEN),
    }


@app.post("/transcribe")
async def transcribe(
    file: Optional[UploadFile] = File(default=None),
    files: Optional[List[UploadFile]] = File(default=None),
    format: str = Query(default="xml", pattern="^(xml|json)$"),
    authorization: Optional[str] = Header(default=None),
):
    """
    Accept one or more sheet music images (PNG/JPG/WEBP) or a PDF, run `homr`,
    and return the generated MusicXML.

    - Pass `file` (single upload) or `files` (multiple strips/pages merged in order).
    - Pass `?format=json` to receive `{ filename, musicxml, pages_processed, elapsed_ms }`,
      or omit (default `xml`) to download raw `application/vnd.recordare.musicxml+xml`.
    """
    _verify_auth(authorization)

    uploads: List[UploadFile] = []
    if file is not None:
        uploads.append(file)
    if files:
        uploads.extend(files)

    if not uploads:
        raise HTTPException(
            status_code=400,
            detail="Upload at least one image or PDF under form field 'file' or 'files'.",
        )
    if len(uploads) > MAX_FILES_PER_REQUEST:
        raise HTTPException(
            status_code=400,
            detail=f"Maximum {MAX_FILES_PER_REQUEST} files per request.",
        )

    started = time.perf_counter()

    with tempfile.TemporaryDirectory(prefix="homr_job_") as tmpdir_str:
        tmpdir = Path(tmpdir_str)
        image_inputs: List[Path] = []

        for idx, upload in enumerate(uploads, start=1):
            orig_name = upload.filename or f"upload_{idx}.png"
            ext = Path(orig_name).suffix.lower()
            if not ext and upload.content_type:
                if "pdf" in upload.content_type:
                    ext = ".pdf"
                elif "jpeg" in upload.content_type or "jpg" in upload.content_type:
                    ext = ".jpg"
                elif "webp" in upload.content_type:
                    ext = ".webp"
                else:
                    ext = ".png"

            if ext not in ALLOWED_EXTS:
                raise HTTPException(
                    status_code=400,
                    detail=f"Unsupported file type '{ext}'. Allowed: PNG, JPG, WEBP, PDF.",
                )

            raw_bytes = await upload.read()
            if not raw_bytes:
                raise HTTPException(status_code=400, detail=f"Uploaded file #{idx} is empty.")
            if len(raw_bytes) > MAX_FILE_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=f"Uploaded file #{idx} exceeds {MAX_FILE_BYTES // (1024 * 1024)} MiB limit.",
                )

            if ext == ".pdf":
                pdf_path = tmpdir / f"source_{idx:03d}.pdf"
                pdf_path.write_bytes(raw_bytes)
                try:
                    rendered = _render_pdf_to_pngs(pdf_path, tmpdir, len(image_inputs) + 1)
                except Exception as exc:
                    logger.exception("PDF rendering failed")
                    raise HTTPException(
                        status_code=400, detail=f"Could not render PDF: {exc}"
                    ) from exc
                image_inputs.extend(rendered)
            else:
                img_path = tmpdir / f"input_{len(image_inputs) + 1:03d}{ext}"
                img_path.write_bytes(raw_bytes)
                image_inputs.append(img_path)

        if not image_inputs:
            raise HTTPException(status_code=400, detail="No renderable score pages found.")

        cmd = ["homr", *[str(p) for p in image_inputs]]
        logger.info("Running homr on %d image(s)", len(image_inputs))

        try:
            proc = subprocess.run(
                cmd,
                cwd=tmpdir,
                capture_output=True,
                text=True,
                timeout=HOMR_TIMEOUT_SECONDS,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise HTTPException(
                status_code=504,
                detail=f"homr timed out after {HOMR_TIMEOUT_SECONDS}s.",
            ) from exc

        if proc.returncode != 0:
            err_tail = (proc.stderr or proc.stdout or "").strip()[-1200:]
            logger.error("homr failed (exit %s): %s", proc.returncode, err_tail)
            raise HTTPException(
                status_code=500,
                detail=f"homr exited with status {proc.returncode}: {err_tail}",
            )

        # Locate the generated .musicxml file (single-file or merged multi-file output)
        xml_files = sorted(
            tmpdir.glob("*.musicxml"),
            key=lambda p: (not p.name.startswith("merged_"), p.stat().st_mtime),
        )
        if not xml_files:
            xml_files = sorted(tmpdir.glob("*.xml"))
        if not xml_files:
            raise HTTPException(
                status_code=500,
                detail="homr completed but did not generate a .musicxml file.",
            )

        output_xml_path = xml_files[0]
        musicxml_text = output_xml_path.read_text(encoding="utf-8", errors="replace")
        elapsed_ms = int((time.perf_counter() - started) * 1000)

        base_stem = Path(uploads[0].filename or "transcription").stem
        safe_stem = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in base_stem) or "score"
        download_name = f"{safe_stem}.musicxml"

        if format == "json":
            return JSONResponse(
                {
                    "filename": download_name,
                    "musicxml": musicxml_text,
                    "pages_processed": len(image_inputs),
                    "elapsed_ms": elapsed_ms,
                }
            )

        return Response(
            content=musicxml_text.encode("utf-8"),
            media_type="application/vnd.recordare.musicxml+xml",
            headers={
                "Content-Disposition": f'attachment; filename="{download_name}"',
                "X-Homr-Pages-Processed": str(len(image_inputs)),
                "X-Homr-Elapsed-Ms": str(elapsed_ms),
            },
        )
