FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=7860

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.11 python3.11-venv python3-pip \
    libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

# Install the same local homr engine used by server.ts and bake its model weights
# into the image so first transcription does not depend on runtime setup.
RUN python3.11 -m venv /app/.homr-venv \
    && /app/.homr-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /app/.homr-venv/bin/pip install --no-cache-dir homr onnxruntime \
    && /app/.homr-venv/bin/homr --init

EXPOSE 7860
CMD ["npm", "start"]
