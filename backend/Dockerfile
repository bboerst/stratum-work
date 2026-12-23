FROM python:3.13.18-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7

WORKDIR /app

# Bound glibc per-thread malloc arenas across worker threads so freed resolver batches return to the OS.
ENV MALLOC_ARENA_MAX=2

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    libc6-dev \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code: every top-level module (a new one can't be left out, #222's gap_fill.py was), plus packages
COPY *.py ./
COPY analytics ./analytics
COPY integrations ./integrations

CMD ["python", "main.py"]
