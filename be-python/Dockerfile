FROM ghcr.io/astral-sh/uv:0.13.13 AS uv
FROM python:3.15.3-slim
COPY --from=uv /uv /uvx /bin/
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PATH="/app/.venv/bin:$PATH"
COPY pyproject.toml uv.lock README.md ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-install-project
COPY . .
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked
CMD ["uvicorn", "be_python.main:app", "--host", "0.0.0.0", "--port", "8000", "--reload"]
