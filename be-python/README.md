# Python backend

Use Python 3.15.3 and [uv](https://docs.astral.sh/uv/). From this directory, install the locked dependencies and start FastAPI.

```sh
uv sync --locked
uv run fastapi dev
```

The health endpoint is `http://127.0.0.1:8000/health`, and the API docs are at `http://127.0.0.1:8000/docs`.

If uv cannot download the pinned interpreter, install [Python 3.15.3](https://www.python.org/downloads/release/python-3153/) and run `uv sync --locked --python 3.15.3`. Docling may compile native dependencies when wheels are unavailable.
