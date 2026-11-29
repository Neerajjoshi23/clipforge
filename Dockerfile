FROM python:3.12-slim AS media-base

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

FROM media-base AS backend-runtime
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN pip install --no-cache-dir uv \
    && uv sync --frozen --no-dev --no-install-project
COPY backend/ ./
RUN uv sync --frozen --no-dev \
    && useradd --create-home --uid 10001 clipforge \
    && chown -R clipforge:clipforge /app

USER clipforge
ENV PATH="/app/backend/.venv/bin:$PATH" PYTHONUNBUFFERED=1
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "clipforge.api:app", "--host", "0.0.0.0", "--port", "8000"]
