"""Optional local WebRTC viewer and MP4 tool for a single Devbox window."""

import argparse
import asyncio
import base64
import io
import json
import logging
import os
import re
import secrets
import tempfile
import time
from fractions import Fraction
from pathlib import Path
from typing import Literal

import av
import httpx
from aiohttp import web
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from aiortc.mediastreams import MediaStreamError
from mcp import ClientSession, types
from mcp.client.streamable_http import streamable_http_client
from mcp.server.fastmcp import FastMCP

HERE = Path(__file__).resolve().parent
FPS = 8
LIFETIME = 180
MAX_IMAGE = 8 * 1024 * 1024
MAX_CLIP = 32 * 1024 * 1024
LOG = logging.getLogger("devbox.video")


class Window:
    """Only observe once. All subsequent captures use the preceding native ID."""

    def __init__(self, client, window_id):
        self.client, self.window_id = client, window_id
        self.observation = None
        self.shape = None
        self.identity = None

    async def next(self, gesture=None):
        if gesture is not None and not self.observation:
            raise RuntimeError("No current frame for input")
        if gesture is None:
            gesture = (
                {"action": "observe", "max_width": 1280, "quality": 78}
                if not self.observation
                else {"action": "wait", "duration_ms": 0}
            )
        args = dict(
            gesture,
            window_id=self.window_id,
            settle_ms=0 if gesture["action"] in ("observe", "wait") else 80,
        )
        if self.observation:
            args["observation_id"] = self.observation
        self.observation = None
        async with asyncio.timeout(10):
            reply = await self.client.call_tool("host_computer_use", args)
        if reply.isError or not reply.structuredContent:
            code = re.search(r"\bCOMPUTER_[A-Z_]+\b", str(reply.content))
            LOG.warning("Window capture rejected (%s)", code.group() if code else "native error")
            raise RuntimeError("Native observation failed. Check the target before retrying any input.")
        data = reply.structuredContent["data"]
        w, h = data["image_width"], data["image_height"]
        identity = tuple(
            data["window"].get(field) for field in ("title", "left", "top", "width", "height")
        )
        if (
            data["window"]["window_id"] != self.window_id
            or not data.get("observation_id")
            or not 1 <= w <= 1280
            or not 1 <= h <= 4096
            or (self.shape and self.shape != (w, h))
            or (self.identity and self.identity != identity)
        ):
            raise RuntimeError("Window identity or geometry changed")
        image = next(item for item in reply.content if item.type == "image")
        if (
            image.mimeType not in ("image/png", "image/jpeg")
            or len(image.data) > MAX_IMAGE * 4 // 3 + 4
        ):
            raise ValueError("Invalid native image")
        self.shape, self.observation = (w, h), data["observation_id"]
        self.identity = identity
        return image

    def decode(self, image):
        raw = base64.b64decode(image.data, validate=True)
        with av.open(
            io.BytesIO(raw), format="png_pipe" if image.mimeType == "image/png" else "jpeg_pipe"
        ) as source:
            frame = next(source.decode(video=0))
        if (frame.width, frame.height) != self.shape:
            raise ValueError("Image dimensions disagree with the observation")
        # 4:2:0 encoders need even dimensions. Input always uses the original still.
        return frame.reformat(
            width=(frame.width + 1) & ~1, height=(frame.height + 1) & ~1, format="yuv420p"
        )


async def record(window, directory, seconds):
    if not directory or not 1 <= seconds <= 10:
        raise ValueError("Recording requires --clips-dir and 1 to 10 seconds")
    output = io.BytesIO()
    with av.open(output, mode="w", format="mp4") as mux:
        stream = mux.add_stream("libx264", rate=FPS)
        stream.cctx.pix_fmt = "yuv420p"
        stream.cctx.options = {"preset": "veryfast", "crf": "20", "tune": "zerolatency"}
        start = time.monotonic()
        count = 0
        last_tick = -1
        for tick in range(seconds * FPS):
            due = start + tick / FPS
            if tick and time.monotonic() > due + 1 / FPS:
                continue
            await asyncio.sleep(max(0, due - time.monotonic()))
            image = await window.next()
            frame = window.decode(image)
            if count == 0:
                stream.cctx.width, stream.cctx.height = frame.width, frame.height
            frame.pts, frame.time_base = tick, Fraction(1, FPS)
            mux.mux(stream.encode(frame))
            count += 1
            last_tick = tick
            if output.tell() > MAX_CLIP:
                raise ValueError("Clip size limit exceeded")
        mux.mux(stream.encode())
    # Frame count alone cannot distinguish gaps from a missing tail. A
    # delayed capture must never publish an MP4 ending before the last tick.
    if last_tick != seconds * FPS - 1 or count < 2 or output.getbuffer().nbytes > MAX_CLIP:
        raise ValueError("Incomplete or oversized recording")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        prefix="devbox-", suffix=".mp4", dir=directory, delete=False
    ) as file:
        try:
            file.write(output.getbuffer())
            file.flush()
        except BaseException:
            file.close()
            Path(file.name).unlink(missing_ok=True)
            raise
    return {
        "path": str(Path(file.name).resolve()),
        "frames": count,
        "fps": FPS,
        "duration_seconds": (last_tick + 1) / FPS,
        "skipped_frames": seconds * FPS - count,
        "observation_id": window.observation,
        "window_id": window.window_id,
    }, image


class Track(VideoStreamTrack):
    def __init__(self, viewer):
        super().__init__()
        self.viewer = viewer
        self.start = self.due = time.monotonic()

    async def recv(self):
        v = self.viewer
        try:
            while not v.done.is_set():
                await v.live.wait()
                await asyncio.sleep(max(0, self.due - time.monotonic()))
                async with v.lock:
                    if not v.live.is_set() or v.done.is_set():
                        continue
                    self.due = time.monotonic() + 1 / FPS
                    frame = v.window.decode(await v.window.next())
                    frame.pts = int((time.monotonic() - self.start) * 90000)
                    frame.time_base = Fraction(1, 90000)
                    return frame
        except Exception as error:  # noqa: BLE001 - end the peer on any capture or codec failure
            LOG.warning("Window stream stopped (%s)", type(error).__name__)
            v.done.set()
        raise MediaStreamError


def pointer(body, shape):
    """Never forward arbitrary JSON, tool names, IDs, text or keys from a peer."""
    action = body.get("action")
    if action not in ("click", "double_click", "drag", "scroll", "move"):
        raise web.HTTPBadRequest()

    def point(value):
        if not isinstance(value, dict):
            raise web.HTTPBadRequest()
        for axis, limit in zip(("x", "y"), shape):
            if type(value.get(axis)) is not int or not 0 <= value[axis] < limit:
                raise web.HTTPBadRequest()
        return {"x": value["x"], "y": value["y"]}

    if action == "drag":
        path = body.get("path")
        if not isinstance(path, list) or not 2 <= len(path) <= 256:
            raise web.HTTPBadRequest()
        ms = body.get("duration_ms")
        if type(ms) is not int or not 0 <= ms <= 5000:
            raise web.HTTPBadRequest()
        return {"action": action, "path": [point(p) for p in path], "duration_ms": ms}
    args = dict(action=action, **point(body))
    if action == "scroll":
        delta = body.get("scroll_y")
        if type(delta) is not int or delta == 0 or abs(delta) > 20:
            raise web.HTTPBadRequest()
        args["scroll_y"] = delta
    if action in ("click", "double_click"):
        if body.get("button", "left") not in ("left", "right", "middle"):
            raise web.HTTPBadRequest()
        args["button"] = body.get("button", "left")
    return args


class Viewer:
    def __init__(self, window, allow_input):
        self.window, self.allow_input = window, allow_input
        self.done, self.live = asyncio.Event(), asyncio.Event()
        self.live.set()
        self.lock = asyncio.Lock()
        self.token = secrets.token_urlsafe(32)
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.pc.on("connectionstatechange", self.connection)
        self.ticket = None
        self.task = None
        self.offered = False

    def connection(self):
        if self.pc.connectionState in ("closed", "failed", "disconnected"):
            self.done.set()

    async def start(self):
        app = web.Application(client_max_size=65536)
        for path in ("/", "/viewer.js", "/viewer.css"):
            app.router.add_get(path, self.page)
        app.router.add_post("/{op:offer|answer|freeze|input|resume|close}", self.request)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        try:
            await web.TCPSite(self.runner, "127.0.0.1", 0).start()
            self.host = f"127.0.0.1:{self.runner.addresses[0][1]}"
            self.task = asyncio.create_task(self.expire())
            return f"http://{self.host}/#{self.token}"
        except BaseException:
            await self.runner.cleanup()
            await self.pc.close()
            raise

    async def expire(self):
        try:
            await asyncio.wait_for(self.done.wait(), LIFETIME)
        except TimeoutError:
            pass
        finally:
            self.done.set()
            self.live.set()
            try:
                await self.pc.close()
            finally:
                await self.runner.cleanup()

    async def stop(self):
        self.done.set()
        if self.task:
            await asyncio.shield(self.task)

    async def page(self, request):
        if request.host != self.host:
            raise web.HTTPForbidden()
        name = request.path[1:] or "index.html"
        return web.Response(
            body=(HERE / name).read_bytes(),
            content_type={
                "index.html": "text/html",
                "viewer.js": "text/javascript",
                "viewer.css": "text/css",
            }[name],
            headers={
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'self'; img-src data:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            },
        )

    async def request(self, request):
        if (
            request.host != self.host
            or request.headers.get("Origin") != "http://" + self.host
            or not secrets.compare_digest(
                request.headers.get("Authorization", "").encode(), ("Bearer " + self.token).encode()
            )
        ):
            raise web.HTTPForbidden()
        if request.content_type != "application/json":
            raise web.HTTPBadRequest()
        try:
            body = await request.json()
        except ValueError:
            raise web.HTTPBadRequest()
        if not isinstance(body, dict):
            raise web.HTTPBadRequest()
        op = request.match_info["op"]
        async with self.lock:
            if self.done.is_set():
                raise web.HTTPGone()
            try:
                data = await self.handle(op, body)
            except web.HTTPException:
                raise
            except Exception:  # noqa: BLE001 - never return native errors or session state to a peer
                self.done.set()
                raise web.HTTPConflict(
                    text="Session stopped. Reobserve before further input."
                ) from None
        return web.json_response(data, headers={"Cache-Control": "no-store"})

    async def handle(self, op, body):
        if op == "close":
            self.done.set()
            return {}
        if op == "offer":
            if self.offered:
                raise web.HTTPConflict()
            self.offered = True
            self.pc.addTransceiver(Track(self), direction="sendonly")
            await self.pc.setLocalDescription(await self.pc.createOffer())
            return {"sdp": self.pc.localDescription.sdp, "type": "offer", "control": self.allow_input}
        if op == "answer":
            if self.pc.signalingState != "have-local-offer":
                raise web.HTTPConflict()
            # No peer-provided ICE destinations. The browser initiates connectivity
            # checks against our host candidates (peer-reflexive discovery).
            sdp = body["sdp"]
            if not isinstance(sdp, str) or "a=candidate:" in sdp or "a=end-of-candidates" in sdp:
                raise web.HTTPBadRequest()
            await self.pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="answer"))
            return {}
        if not self.allow_input:
            raise web.HTTPForbidden()
        if self.pc.connectionState != "connected":
            raise web.HTTPConflict()
        if op == "freeze" and self.live.is_set():
            self.live.clear()
            image = await self.window.next()
        elif self.ticket and self.ticket == body.get("ticket") and not self.live.is_set():
            if op == "resume":
                self.ticket = None
                self.live.set()
                return {}
            if op != "input":
                raise web.HTTPConflict()
            args = pointer(body, self.window.shape)
            self.ticket = None
            image = await self.window.next(args)
        else:
            raise web.HTTPConflict()
        # Expiry and peer loss can happen while the native call is in flight.
        if self.done.is_set():
            raise web.HTTPGone(text="Session ended. Observe again before further input.")
        self.ticket = secrets.token_urlsafe(18)
        return {"ticket": self.ticket, "image": f"data:{image.mimeType};base64,{image.data}"}


async def serve(client, args):
    mcp = FastMCP("Devbox window video", log_level="WARNING")
    viewer = None
    lock = asyncio.Lock()

    @mcp.tool(
        annotations=types.ToolAnnotations(
            readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True
        ),
        structured_output=False,
    )
    async def host_computer_video(
        action: Literal["open", "clip", "close", "status"], window_id: str = "", seconds: int = 3
    ):
        """Open a private local WebRTC viewer or capture a 1–10 second MP4 for video inspection.
        Use a window_id from host_computer_windows. Opening or recording focuses the target.
        Close the viewer before using native input or recording. Clip returns a local path and
        the final image with a single-use observation_id. Never share the private viewer URL.
        """
        nonlocal viewer
        async with lock:
            active = viewer is not None and not viewer.done.is_set()
            if action == "status":
                return {
                    "active": active,
                    "input_enabled": args.allow_input,
                    "recording_enabled": bool(args.clips_dir),
                }
            if action == "close":
                if viewer:
                    await viewer.stop()
                    viewer = None
                return {"active": False}
            if active:
                raise ValueError("Close the active viewer first")
            if viewer:
                await viewer.stop()
                viewer = None
            if not 5 <= len(window_id) <= 100:
                raise ValueError("Specify a window_id from host_computer_windows")
            window = Window(client, window_id)
            if action == "clip":
                async with asyncio.timeout(22):
                    info, image = await record(window, args.clips_dir, seconds)
                return [types.TextContent(type="text", text=json.dumps(info)), image]
            candidate = Viewer(window, args.allow_input)
            url = await candidate.start()
            viewer = candidate
            return {
                "viewer_url": url,
                "expires_in_seconds": LIFETIME,
                "input_enabled": args.allow_input,
            }

    try:
        if args.stdio:
            await mcp.run_stdio_async()
        elif args.list:
            reply = await client.call_tool("host_computer_windows", {})
            if reply.isError:
                raise RuntimeError("Window discovery failed")
            print(json.dumps(reply.structuredContent["data"]["windows"]))
        elif args.record:
            info, _ = await record(Window(client, args.window_id), args.clips_dir, args.record)
            print(json.dumps(info))
        else:
            viewer = Viewer(Window(client, args.window_id), args.allow_input)
            print(await viewer.start(), flush=True)
            await asyncio.shield(viewer.task)
    finally:
        if viewer:
            await viewer.stop()


async def main():
    for logger in ("aioice", "httpx", "aiortc"):
        logging.getLogger(logger).setLevel(logging.WARNING)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True, type=int, help="Local Devbox MCP port")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--stdio", action="store_true", help="Expose host_computer_video via MCP stdio")
    mode.add_argument("--list", action="store_true")
    mode.add_argument("--window-id")
    parser.add_argument("--allow-input", action="store_true")
    parser.add_argument("--clips-dir", type=Path)
    parser.add_argument(
        "--record", type=int, choices=range(1, 11), help="Record seconds instead of opening"
    )
    args = parser.parse_args()
    if args.record and not (args.window_id and args.clips_dir):
        parser.error("--record needs --window-id and --clips-dir")
    token = os.environ.get("DEVBOX_VIDEO_BEARER")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    async with (
        httpx.AsyncClient(headers=headers, trust_env=False, follow_redirects=False) as http,
        streamable_http_client(f"http://127.0.0.1:{args.port}/mcp", http_client=http) as (rx, tx, _),
        ClientSession(rx, tx) as client,
    ):
        await client.initialize()
        await serve(client, args)


if __name__ == "__main__":
    asyncio.run(main())
