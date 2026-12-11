"""Exercise real Node/Python HTTP streams with isolated databases and a local LLM stub.

Run after `npm run build` in be-node and starting PostgreSQL/RabbitMQ:
  uv run --project be-python python scripts/smoke-chat.py

Uses DATABASE_URL/RABBITMQ_URL from the root .env (environment takes precedence).
Creates uniquely named *_test databases and drops only those databases in finally.
Never calls hosted LLM providers or Ollama and never changes the application's databases.
"""

import asyncio
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

from dotenv import dotenv_values
import httpx
import psycopg
from psycopg import sql

ROOT = Path(__file__).resolve().parents[1]
VECTOR = [1.0] + [0.0] * 767
STATE = {"answers": 0, "rewrites": 0, "disconnected": threading.Event()}


class Stub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def respond(self, body):
        encoded = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def event(self, body):
        self.wfile.write(("data: " + json.dumps(body) + "\n\n").encode())
        self.wfile.flush()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/embed":
            assert body["input"][0].startswith("search_query: ")
            self.respond({"embeddings": [VECTOR]})
            return
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        if not body.get("stream"):
            STATE["rewrites"] += 1
            self.respond({"id": "rewrite", "object": "chat.completion", "created": 1,
                          "model": "local-chat-model", "choices": [{"index": 0,
                          "message": {"role": "assistant", "content": "What is the retention period?"},
                          "finish_reason": "stop"}],
                          "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})
            return
        STATE["answers"] += 1
        assert "Use ONLY" in body["messages"][0]["content"]
        prompt = body["messages"][-1]["content"]
        assert "Retention is 30 days." in prompt
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.send_header("x-request-id", "smoke-provider")
        self.end_headers()
        self.close_connection = True
        base = {"id": "answer", "object": "chat.completion.chunk", "created": 1,
                "model": "local-chat-model"}
        try:
            self.event({**base, "choices": [{"index": 0, "delta": {"reasoning_content": "PRIVATE_THINKING"}, "finish_reason": None}]})
            fragments = ["The retention ", "period is ", "30 days [S1]."]
            for index, fragment in enumerate(fragments):
                self.event({**base, "choices": [{"index": 0, "delta": {"content": fragment}, "finish_reason": None}]})
                if index == 0 and "SLOW" in prompt:
                    # Detect connection close while sending no more data; cancellation
                    # must propagate without waiting for a subsequent provider token.
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        readable, _, _ = select.select([self.connection], [], [], .1)
                        if readable and self.connection.recv(1, socket.MSG_PEEK) == b"":
                            STATE["disconnected"].set()
                            return
                time.sleep(.15)
            if "FAIL" in prompt:
                self.event({"error": {"message": "DO_NOT_EXPOSE_PROVIDER_DETAIL", "type": "server_error", "code": "server_error"}})
                return
            reason = "length" if "TRUNCATE" in prompt else "stop"
            self.event({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": reason}]})
            self.event({**base, "choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}})
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            STATE["disconnected"].set()


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def database_url(source, name, sqlalchemy=False):
    parsed = urlsplit(source.replace("postgresql+psycopg://", "postgresql://", 1))
    if not name.endswith("_test") and name != "postgres":
        raise ValueError("Only test databases may be created")
    url = urlunsplit(parsed._replace(path="/" + name, query=""))
    return url.replace("postgresql://", "postgresql+psycopg://", 1) if sqlalchemy else url


def command(args, cwd, env):
    result = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode:
        # Captured tool output can contain connection strings; never echo it.
        raise RuntimeError(f"{args[0]} {args[1]} failed with exit code {result.returncode}")


async def wait_ready(client, url, process):
    for _ in range(100):
        if process.poll() is not None:
            raise RuntimeError("Test service exited before becoming ready")
        try:
            if (await client.get(url)).status_code == 200:
                return
        except httpx.HTTPError:
            pass
        await asyncio.sleep(.1)
    raise RuntimeError("Test service did not become ready")


async def events(response):
    response.raise_for_status()
    assert response.headers["content-type"].startswith("text/event-stream")
    event, data = "message", []
    async for line in response.aiter_lines():
        if not line:
            if data:
                yield event, json.loads("\n".join(data))
            event, data = "message", []
        elif line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:].lstrip(" "))


async def exercise(client, node_url, python_url, vector_url):
    response = await client.post(node_url + "/chat/sessions")
    assert response.status_code == 201, "Node session creation failed"
    session_id = response.json()["id"]
    endpoint = f"{node_url}/chat/sessions/{session_id}/messages"

    async def send(question, message_id=None):
        started = time.monotonic()
        received = []
        async with client.stream("POST", endpoint, json={"clientMessageId": message_id or str(uuid4()), "content": question}) as stream:
            async for event, data in events(stream):
                received.append((event, data, time.monotonic() - started))
        return received

    empty = await send("Is anything indexed?")
    assert empty[-1][0] == "done" and STATE["answers"] == 0
    assert any("No PDFs" in data.get("text", "") for _, data, _ in empty)
    with psycopg.connect(vector_url) as db:
        db.execute("INSERT INTO document_embeddings (document_id,chunk_index,page_number,original_name,filename,model,content,embedding) VALUES (%s,0,2,'sample.pdf','sample.pdf','nomic-embed-text:v1.5','Retention is 30 days.',%s::vector)", (uuid4(), json.dumps(VECTOR)))

    message_id = str(uuid4())
    answer = await send("What is the retention period?", message_id)
    assert answer[-1][0] == "done"
    deltas = [(data["text"], elapsed) for event, data, elapsed in answer if event == "delta"]
    assert len(deltas) == 3 and answer[-1][2] - deltas[0][1] >= .25, "Answer was buffered"
    assert "".join(text for text, _ in deltas) == "The retention period is 30 days [S1]."
    assert answer[-1][1]["usage"]["totalTokens"] == 135, "Rewrite usage was not aggregated"
    sources = next(data["sources"] for event, data, _ in answer if event == "sources")
    assert sources[0]["filename"] == "sample.pdf" and sources[0]["page"] == 2
    duplicate = await client.post(endpoint, json={"clientMessageId": message_id, "content": "Duplicate"})
    assert duplicate.status_code == 409
    history = (await client.get(endpoint)).json()["items"]
    assert history[-1]["status"] == "completed" and history[-1]["content"].endswith("[S1].")
    assert "PRIVATE_THINKING" not in json.dumps(history)
    assert (await client.get(node_url + "/chat/sessions")).json()["items"][0]["id"] == session_id

    STATE["disconnected"].clear()
    async with client.stream("POST", endpoint, json={"clientMessageId": str(uuid4()), "content": "SLOW retention question"}) as stream:
        async for event, _ in events(stream):
            if event == "delta":
                break
    for _ in range(30):
        history = (await client.get(endpoint)).json()["items"]
        if history[-1]["status"] == "interrupted" and STATE["disconnected"].is_set():
            break
        await asyncio.sleep(.1)
    assert history[-1]["status"] == "interrupted", "Cancellation was not saved"
    assert history[-1]["content"], "Partial text was lost"
    assert STATE["disconnected"].is_set(), "Quiet provider was not promptly cancelled"

    for question in ("TRUNCATE retention question", "FAIL retention question"):
        failed = await send(question)
        assert failed[-1][0] == "error" and not any(event == "done" for event, _, _ in failed)
        assert "DO_NOT_EXPOSE_PROVIDER_DETAIL" not in json.dumps(failed)
        assert (await client.get(endpoint)).json()["items"][-1]["status"] == "failed"
    node_metrics = (await client.get(node_url + "/metrics")).text
    python_metrics = (await client.get(python_url + "/metrics")).text
    for name in ("chat_generations_total", "chat_time_to_first_token_seconds", "chat_streams_active"):
        assert name in node_metrics
    assert 'outcome="failed"' in node_metrics and 'outcome="interrupted"' in node_metrics
    assert "minimax_tokens_total" in python_metrics and "rag_retrieval_duration_seconds" in python_metrics
    assert STATE["rewrites"] >= 1
    print("PASS: real Node/Python HTTP + PostgreSQL: empty index, retrieval, incremental streaming, history, duplicates, quiet-provider cancellation, incomplete/error answers, usage and metrics")


def main():
    env = {**{key: value for key, value in dotenv_values(ROOT / ".env").items() if value is not None}, **os.environ}
    if not env.get("DATABASE_URL") or not env.get("RABBITMQ_URL"):
        raise RuntimeError("Configure DATABASE_URL and RABBITMQ_URL first")
    if not (ROOT / "be-node/dist/chat").exists():
        raise RuntimeError("Run npm run build in be-node first")
    suffix = uuid4().hex[:12]
    names = [f"rag_chat_{suffix}_test", f"rag_vectors_{suffix}_test"]
    admin_url = database_url(env["DATABASE_URL"], "postgres")
    node_db = database_url(env["DATABASE_URL"], names[0])
    vector_db = database_url(env["DATABASE_URL"], names[1])
    stub = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    stub.daemon_threads = True
    processes, created = [], []
    stub_started = False
    with tempfile.TemporaryDirectory(prefix="rag-chat-smoke-") as temp:
        try:
            with psycopg.connect(admin_url, autocommit=True) as admin:
                for name in names:
                    admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
                    created.append(name)
            node_env = {**env, "DATABASE_URL": node_db}
            py_env = {**env, "VECTOR_DATABASE_URL": database_url(env["DATABASE_URL"], names[1], True)}
            command(["npm", "run", "db:migrate:deploy"], ROOT / "be-node", node_env)
            command([str(ROOT / "be-python/.venv/bin/alembic"), "upgrade", "head"], ROOT / "be-python", py_env)
            threading.Thread(target=stub.serve_forever, daemon=True).start()
            stub_started = True
            py_port, node_port = free_port(), free_port()
            while node_port == py_port:
                node_port = free_port()
            python_url, node_url = f"http://127.0.0.1:{py_port}", f"http://127.0.0.1:{node_port}"
            stub_url = f"http://127.0.0.1:{stub.server_port}"
            # Override all provider settings so real credentials/endpoints cannot leak into the smoke test.
            py_env.update({"LLM_MODEL": "openai/local-chat-model", "LLM_API_KEY": "local-smoke-only",
                           "LLM_BASE_URL": stub_url + "/v1", "LLM_MAX_TOKENS": "8192",
                           "LLM_REASONING_EFFORT": "", "OLLAMA_BASE_URL": stub_url})
            node_env.update({"PYTHON_API_BASE_URL": python_url, "PORT": str(node_port)})
            with open(Path(temp) / "python.log", "w+") as py_log, open(Path(temp) / "node.log", "w+") as node_log:
                py = subprocess.Popen([str(ROOT / "be-python/.venv/bin/python"), "-m", "uvicorn", "be_python.main:app", "--host", "127.0.0.1", "--port", str(py_port)], cwd=ROOT / "be-python", env=py_env, stdout=py_log, stderr=subprocess.STDOUT)
                processes.append(py)
                node = subprocess.Popen(["node", "dist/main.js"], cwd=ROOT / "be-node", env=node_env, stdout=node_log, stderr=subprocess.STDOUT)
                processes.append(node)

                async def run():
                    async with httpx.AsyncClient(timeout=30) as client:
                        await asyncio.gather(wait_ready(client, python_url + "/health", py), wait_ready(client, node_url + "/metrics", node))
                        await exercise(client, node_url, python_url, vector_db)
                asyncio.run(run())
        finally:
            for process in reversed(processes):
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
            if stub_started:
                stub.shutdown()
            stub.server_close()
            with psycopg.connect(admin_url, autocommit=True) as admin:
                for name in created:
                    with suppress(Exception):
                        admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


if __name__ == "__main__":
    main()
