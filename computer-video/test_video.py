"""Deterministic slow capture and teardown checks without a real desktop."""

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import av
from aiohttp import web
from devbox_video import Viewer, record


class VideoTests(unittest.IsolatedAsyncioTestCase):
    async def test_late_capture_cannot_publish_short_mp4(self):
        window = Mock()

        def blank(_):
            frame = av.VideoFrame(32, 32, "yuv420p")
            for plane in frame.planes:
                plane.update(bytes(plane.buffer_size))
            return frame

        window.decode.side_effect = blank
        with tempfile.TemporaryDirectory() as folder, patch("devbox_video.time") as clock:
            clock.monotonic.return_value = 0

            async def slow():
                clock.monotonic.return_value += 0.125 if not clock.monotonic.return_value else 2

            window.next = AsyncMock(side_effect=slow)
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                await record(window, Path(folder), 1)
            self.assertEqual(window.next.await_count, 2)
            self.assertFalse(list(Path(folder).iterdir()))

    async def test_cancelled_stop_does_not_cancel_cleanup(self):
        viewer = Viewer(None, False)
        entered, release = asyncio.Event(), asyncio.Event()

        async def cleanup():
            entered.set()
            await release.wait()

        viewer.runner = Mock(cleanup=cleanup)
        viewer.task = asyncio.create_task(viewer.expire())
        caller = asyncio.create_task(viewer.stop())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            caller.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await caller
        finally:
            release.set()
        await viewer.stop()
        self.assertTrue(viewer.task.done())
        self.assertFalse(viewer.task.cancelled())

    async def test_expiry_during_freeze_or_input_issues_no_ticket(self):
        for operation in ("freeze", "input"):
            with self.subTest(operation=operation), patch("devbox_video.RTCPeerConnection") as peer:
                peer.return_value.connectionState = "connected"
                window = Mock(shape=(800, 600))
                viewer = Viewer(window, True)
                window.next = AsyncMock(side_effect=lambda *_, done=viewer.done: done.set())
                if operation == "input":
                    viewer.live.clear()
                    viewer.ticket = "current"
                with self.assertRaises(web.HTTPGone):
                    await viewer.handle(
                        operation, {"action": "click", "x": 1, "y": 2, "ticket": "current"}
                    )
                self.assertIsNone(viewer.ticket)
                window.next.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
