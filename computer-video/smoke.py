"""Invoked by the native X11 fixture against its own isolated MCP server."""

import asyncio
import json
import os
import sys
from pathlib import Path
from urllib.parse import urldefrag

import av
import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client
from playwright.async_api import async_playwright


async def verify(session, page, window_id, control, port):
    async def native(**kwargs):
        async with (
            httpx.AsyncClient(trust_env=False) as http,
            streamable_http_client(f"http://127.0.0.1:{port}/mcp", http_client=http) as (rx, tx, _),
            ClientSession(rx, tx) as client,
        ):
            await client.initialize()
            result = await client.call_tool("host_computer_use", dict(window_id=window_id, **kwargs))
            assert not result.isError

    async def call(action, **kwargs):
        reply = await session.call_tool("host_computer_video", dict(action=action, **kwargs))
        assert not reply.isError, reply.content[0].text[:300]
        return json.loads(reply.content[0].text)

    async def screenshot(name):
        folder = os.getenv("DEVBOX_VIDEO_QA_DIR")
        if folder:
            await page.screenshot(path=Path(folder) / f"{name}.png")

    assert (await call("status"))["input_enabled"] is control
    if control:
        clip = await call("clip", window_id=window_id, seconds=2)
        with av.open(clip["path"]) as video:
            stream = video.streams.video[0]
            assert stream.duration * stream.time_base == clip["duration_seconds"] == 2
            assert clip["frames"] + clip["skipped_frames"] == 2 * clip["fps"]
            frames = list(video.decode(video=0))
            assert len(frames) == clip["frames"] >= 2 and frames[0].width == 800
            assert not video.streams.audio and clip["observation_id"]
            print(f"Decoded {len(frames)} MP4 frames")
        await native(action="wait", duration_ms=0, observation_id=clip["observation_id"])
    data = await call("open", window_id=window_id)
    url, token = urldefrag(data["viewer_url"])
    headers = {"Origin": url.rstrip("/"), "Authorization": "Bearer " + token}
    async with httpx.AsyncClient(base_url=url, trust_env=False) as client:
        assert (await client.post("offer", json={})).status_code == 403
        assert (
            await client.post(
                "offer", headers={**headers, "Origin": "https://example.invalid"}, json={}
            )
        ).status_code == 403
        issues = []
        page.on("pageerror", lambda error: issues.append(str(error)))
        page.on(
            "console", lambda msg: issues.append(msg.text) if msg.type in ("error", "warning") else None
        )
        await page.goto(data["viewer_url"])
        assert await page.title() == "Devbox · Window viewer"
        await (
            page.locator("#status")
            .filter(has_text="Connecting")
            .wait_for(state="hidden", timeout=16000)
        )
        assert page.url == url
        await screenshot("live" if control else "mobile")
        assert await page.locator("#status").text_content() == "Live", (
            await page.locator("body").inner_text(),
            issues,
        )
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for _ in range(100):
            if await page.evaluate(
                "document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames >= 3"
            ):
                break
            await asyncio.sleep(0.05)
        else:
            raise AssertionError(
                ("Video did not advance", await page.locator("body").inner_text(), issues)
            )
        print("Received WebRTC video in Chromium", await page.locator("#size").text_content())
        assert (await client.post("offer", headers=headers, json={})).status_code == 409
        if not control:
            assert (await client.post("freeze", headers=headers, json={})).status_code == 403
            assert not await page.locator("#control").is_visible()
        else:
            async with page.expect_download(timeout=10000) as download:
                await page.locator("#save").click()
            with av.open(str(await (await download.value).path())) as video:
                assert sum(1 for _ in video.decode(video=0)) > 2
            async with page.expect_response(url + "freeze") as freeze:
                await page.locator("#control").click()
            old = (await (await freeze.value).json())["ticket"]
            for bad in ({"action": "type", "text": "forbidden"}, {"action": "click", "x": 800, "y": 0}):
                assert (
                    await client.post("input", headers=headers, json={"ticket": old, **bad})
                ).status_code == 400
            still = page.locator("img")
            await still.wait_for(state="visible")
            await screenshot("control")
            rect = await still.bounding_box()
            assert rect["width"] == 800 and rect["height"] == 600
            x, y = rect["x"], rect["y"]
            # A second input device can resume and freeze while a mouse is
            # held. Releasing the original stroke must not act on the new still.
            inputs = []
            page.on(
                "request", lambda req: inputs.append(req.method) if req.url == url + "input" else None
            )
            await page.mouse.move(x + 121, y + 123)
            await page.mouse.down()
            await page.locator("#control").evaluate("button => button.click()")
            await page.get_by_text("Live", exact=True).wait_for()
            async with page.expect_response(url + "freeze") as refreeze:
                await page.locator("#control").evaluate("button => button.click()")
            current = (await (await refreeze.value).json())["ticket"]
            assert current != old
            await still.wait_for(state="visible")
            await page.mouse.up()
            await page.wait_for_selector("#control:enabled")
            assert not inputs, "Gesture crossed a frame change"
            await page.mouse.click(x + 123, y + 125)
            await page.wait_for_selector("#control:enabled")
            assert inputs == ["POST"]
            assert (
                await client.post(
                    "input",
                    headers=headers,
                    json={"ticket": current, "action": "click", "x": 2, "y": 2},
                )
            ).status_code == 409
            await page.mouse.move(x + 200, y + 235)
            await page.mouse.down()
            await page.mouse.move(x + 582, y + 238, steps=5)
            await page.mouse.up()
            await page.wait_for_selector("#control:enabled")
            await screenshot("dropped")
            # Cross the drag threshold once, then jitter within the click
            # radius long enough to compact the point buffer several times.
            await page.mouse.move(x + 220, y + 225)
            await still.evaluate("""el => el.addEventListener('pointerdown', event => {
                const {clientX, clientY, pointerId} = event;
                for (let i = 0; i < 600; ++i) {
                    el.dispatchEvent(new PointerEvent('pointermove', {
                        pointerId, clientY, clientX: clientX + (i === 0 ? 10 : i % 2)
                    }));
                }
            }, {once: true})""")
            async with page.expect_response(url + "input") as returned:
                await page.mouse.down()
                await page.mouse.up()
            response = await returned.value
            gesture = response.request.post_data_json
            assert response.ok and gesture["action"] == "drag"
            assert len(gesture["path"]) <= 256 and {"x": 230, "y": 225} in gesture["path"]
            await page.wait_for_selector("#control:enabled")
            await page.set_viewport_size({"width": 400, "height": 800})
            scaled = await still.bounding_box()
            assert scaled["width"] == 400 and scaled["height"] == 300
            await page.mouse.click(scaled["x"] + 60, scaled["y"] + 75)
            await page.wait_for_selector("#control:enabled")
            await screenshot("scaled")
            before = await page.evaluate(
                "document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames"
            )
            await page.locator("#control").click()
            await page.get_by_text("Live", exact=True).wait_for()
            for _ in range(100):
                if (
                    await page.evaluate(
                        "document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames"
                    )
                    >= before + 3
                ):
                    break
                await asyncio.sleep(0.05)
            else:
                raise AssertionError("Stream did not resume after input")
        assert not issues, issues
        if control:
            await page.locator("#stop").click()
        else:
            # Invalidate the live stream's observation from another MCP session.
            await native(action="observe")
        await page.get_by_text("Ended", exact=True).wait_for(timeout=16000)
        assert not await page.locator("video").is_visible()
        assert not issues, issues
    await call("close")
    assert not (await call("status"))["active"]
    async with httpx.AsyncClient(base_url=url, trust_env=False) as closed:
        try:
            await closed.get("/")
        except httpx.ConnectError:
            pass
        else:
            raise AssertionError("Viewer still listening after close")


async def main():
    port, window_id = sys.argv[1:]
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(executable_path=os.getenv("DEVBOX_VIDEO_CHROMIUM"))
        print("Chromium", browser.version)
        for control in (True, False):
            args = ["-B", str(Path(__file__).with_name("devbox_video.py")), "--stdio", "--port", port]
            if control:
                args.extend(["--allow-input", "--clips-dir", str(Path.cwd() / "clips")])
            server = StdioServerParameters(command=sys.executable, args=args)
            async with stdio_client(server) as (rx, tx), ClientSession(rx, tx) as session:
                await session.initialize()
                page = await browser.new_page(
                    viewport={"width": 1280, "height": 850}
                    if control
                    else {"width": 390, "height": 844}
                )
                page.set_default_timeout(10000)
                await verify(session, page, window_id, control, port)
                await page.close()
        await browser.close()
    print("Verified native video, one-time input, view-only mode, and session cleanup")


if __name__ == "__main__":
    asyncio.run(main())
