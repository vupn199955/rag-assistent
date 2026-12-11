"""Validated stateless chat endpoints and cancellation-safe SSE transport."""

import asyncio
from contextlib import suppress
import json
import logging
import time
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from starlette.responses import StreamingResponse

from be_python.domain.chat import CHAT_CONTEXT, ChatError
from be_python.infrastructure.chat import ChatRuntime, ChatSettings

logger = logging.getLogger("be_python.chat")
router = APIRouter(prefix="/chat")
NonemptyText = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=10_000)]


class DisconnectAwareStreamingResponse(StreamingResponse):
    """Watch disconnects even on ASGI 2.4 while the provider is silent.

    Starlette's ASGI 2.4 path checks disconnects only when sending a chunk.
    A dedicated receive task aborts the paid provider call immediately instead.
    """

    async def __call__(self, scope, receive, send) -> None:
        async def send_content():
            try:
                await self.stream_response(send)
            finally:
                await self.body_iterator.aclose()

        sending = asyncio.create_task(send_content())
        disconnected = asyncio.create_task(self.listen_for_disconnect(receive))
        try:
            done, _ = await asyncio.wait({sending, disconnected}, return_when=asyncio.FIRST_COMPLETED)
            if sending in done:
                try:
                    await sending
                except OSError:
                    pass
        finally:
            for task in (sending, disconnected):
                if not task.done():
                    task.cancel()
            await asyncio.gather(sending, disconnected, return_exceptions=True)
        if self.background is not None:
            await self.background()


class SessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sessionId: UUID


class HistoryMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["user", "assistant"]
    content: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=60_000)]


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requestId: UUID
    userMessageId: UUID
    assistantMessageId: UUID
    content: NonemptyText
    history: list[HistoryMessage] = Field(default_factory=list, max_length=40)

    @model_validator(mode="after")
    def validate_history(self) -> "ChatRequest":
        if len(self.history) % 2 or any(item.role != ("user" if index % 2 == 0 else "assistant")
                                      for index, item in enumerate(self.history)):
            raise ValueError("History must contain complete ordered user/assistant pairs")
        if sum(len(item.content) for item in self.history) > 60_000:
            raise ValueError("History exceeds the context limit")
        return self


def runtime(request: Request) -> ChatRuntime:
    """Lazy configuration keeps health and metrics usable without a model key."""
    try:
        if getattr(request.app.state, "chat_runtime", None) is None:
            request.app.state.chat_runtime = ChatRuntime(ChatSettings.from_env(), request.app.state.http_metrics)
        return request.app.state.chat_runtime
    except ChatError as error:
        raise HTTPException(503, detail={"code": error.code, "message": str(error)}) from None
    except Exception:
        raise HTTPException(503, detail={"code": "CHAT_NOT_CONFIGURED", "message": "Chat is unavailable. Configure the Python chat service and try again."}) from None


@router.post("/sessions", status_code=201)
async def create_session(body: SessionRequest, request: Request) -> dict[str, str]:
    service = runtime(request)
    return {"id": str(body.sessionId), "model": service.settings.model}


def sse(event: str, data: dict) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n".encode()


async def stream_events(service: ChatRuntime, session_id: str, body: ChatRequest):
    """One bounded pending read enables heartbeats without buffering answers."""
    correlation = {"sessionId": session_id, "requestId": str(body.requestId),
                   "assistantMessageId": str(body.assistantMessageId)}
    started = time.perf_counter()
    token = CHAT_CONTEXT.set(correlation)
    outcome = "interrupted"
    iterator = service.assistant.events(session_id, body.model_dump(mode="json"))
    pending = None
    try:
        async with asyncio.timeout(service.settings.timeout):
            while True:
                pending = asyncio.create_task(anext(iterator))
                while True:
                    done, _ = await asyncio.wait({pending}, timeout=15)
                    if done:
                        break
                    yield b": heartbeat\n\n"
                try:
                    event, data = pending.result()
                except StopAsyncIteration:
                    break
                yield sse(event, data)
                if event == "done":
                    outcome = "completed"
    except TimeoutError:
        outcome = "timeout"
        yield sse("error", {"code": "CHAT_TIMEOUT", "message": "The answer timed out. Try a narrower question."})
    except ChatError as error:
        outcome = "failed"
        yield sse("error", {"code": error.code, "message": str(error)})
    except (asyncio.CancelledError, GeneratorExit):
        raise
    except Exception:
        outcome = "failed"
        yield sse("error", {"code": "CHAT_UNAVAILABLE", "message": "The answer could not be completed. Please try again."})
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await pending
        with suppress(Exception):
            await iterator.aclose()
        logger.info(json.dumps({**correlation, "stage": "stream", "outcome": outcome,
                               "durationSeconds": time.perf_counter() - started}))
        CHAT_CONTEXT.reset(token)


@router.post("/sessions/{session_id}/messages")
async def chat_message(session_id: UUID, body: ChatRequest, request: Request) -> StreamingResponse:
    service = runtime(request)
    return DisconnectAwareStreamingResponse(stream_events(service, str(session_id), body), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})
