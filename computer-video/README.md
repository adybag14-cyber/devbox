# Devbox window video

Use the optional companion to watch **one selected Windows or X11 window** in a local browser, or make a short silent MP4 for a video-capable client. It runs separately from the native bundle. The browser receives a WebRTC video track, with an optional mode for mouse input. No desktop-wide capture, microphone, camera, public signaling service or model upload is involved.

## Run it locally

Start with [native computer use](../docs/COMPUTER_USE.md) working on the machine running the companion. Use the local MCP HTTP port. The example uses 3000. Keep the server's existing access controls. If your server uses a bearer token, supply a token with the necessary host permissions through `DEVBOX_VIDEO_BEARER` in the companion's process environment. Window discovery requires host read permission and observation requires host execution permission.

From the repository root, use Python 3.12 in an isolated environment. On Windows with uv installed, run the following in PowerShell.

```powershell
uv venv --python 3.12 .cpp-build/video-env
$python = (Resolve-Path .cpp-build/video-env/Scripts/python.exe).Path
uv pip install --python $python --only-binary :all: -r computer-video/requirements.txt
$port = 3000
& $python computer-video/devbox_video.py --port $port --list
$window = Read-Host 'Exact window_id from the list'
& $python computer-video/devbox_video.py --port $port --window-id $window
```

On Linux, use a desktop with XTEST and an authorized X11 display.

```sh
python3.12 -m venv .cpp-build/video-env
py=.cpp-build/video-env/bin/python
"$py" -m pip install --only-binary=:all: -r computer-video/requirements.txt
port=3000
"$py" computer-video/devbox_video.py --port "$port" --list
read -r window
"$py" computer-video/devbox_video.py --port "$port" --window-id "$window"
```

Open the printed private URL once in Chromium on the companion machine. The session expires after 180 seconds, including time before connecting. **End session** closes the peer and listener. Treat the URL as a credential. Keep it out of shared chats, logs, screenshots and browser sync. Reloading requires a fresh session. The signaling listener binds to 127.0.0.1. ICE uses local network interfaces with no STUN or TURN server. A loopback-only network namespace may lack usable ICE candidates.

The stream targets 8 frames per second at up to 1280 pixels wide. Native screenshot speed and transport determine the actual rate. The source uses one initial `observe`, then chains zero-duration `wait` actions against the last native observation. It does not reacquire focus. Another observation of the same window, loss of focus, occlusion or a changed window can end the stream. Use a viewer on a separate desktop from the target, such as a host browser watching an isolated X11 desktop. A viewer competing for focus on the same desktop can interrupt capture. Do not run other input clients against the window while watching.

## Pointer input and recording

- The viewer starts in view-only mode. To enable input explicitly, add `--allow-input` when starting the companion, then choose **Freeze & control**. The viewer fetches a fresh native still. This avoids aiming at a delayed video frame. The browser maps the displayed image back to its original pixels, including when scaled.
- Click or drag on the still, use the wheel to scroll, or select double-click, right-click or move. The gesture is delivered on release. A drag leaving the picture is cancelled. Each accepted gesture consumes the still's single-use ticket and native observation. Inspect the refreshed image before acting again. **Resume live** restarts capture. No browser-supplied text, keys, window IDs or commands are forwarded.
- If acknowledgement is lost, assume input may have occurred. Inspect a fresh observation before deciding what to do. Closing the viewer cannot undo input already sent. The native guard limits a gesture to five seconds.
- **Save 5s clip** downloads a silent WebM in browsers with VP8 MediaRecorder support. View-only clients can save the video they see. For an MP4, run the following after closing the viewer. The companion writes a new file in the explicitly selected directory. The maximum recording is ten seconds or 32 MiB. Delete clips when no longer needed.

```powershell
& $python computer-video/devbox_video.py --port $port --window-id $window --record 3 --clips-dir "$env:LOCALAPPDATA\Devbox\clips"
```

## Give an MCP client a video tool

Register a separate **stdio** server using the absolute Python interpreter path above. Pass the absolute script path and the port of the same native Devbox used for window discovery. For example, the following is a Linux client configuration fragment. Omit `--clips-dir` to disable MP4 recording. Add `--allow-input` only to grant pointer access to the holder of a viewer URL.

```json
{
  "mcpServers": {
    "devbox-video": {
      "command": "/home/me/devbox/.cpp-build/video-env/bin/python",
      "args": ["/home/me/devbox/computer-video/devbox_video.py", "--stdio", "--port", "3000", "--clips-dir", "/home/me/private-clips"]
    }
  }
}
```

The extra server exposes `host_computer_video`. The native server continues to own `host_computer_windows` and `host_computer_use`.

| Action | Input | Result |
| --- | --- | --- |
| `open` | `window_id` | Private local viewer URL. Connecting the browser brings the target to the foreground. |
| `status` | None | Session state and enabled options |
| `close` | None | Ends the current viewer |
| `clip` | `window_id`, optional `seconds` from 1 to 10 | Local MP4 path, duration, frame count, skipped frames, target rate, final native still and its single-use observation ID |

When capture is slow, the recorder preserves timestamps and reports missed samples in `skipped_frames`. If the last sample is missed, recording fails without publishing a shortened file.

For an agent, close any viewer and call `host_computer_video` with `{"action":"clip","window_id":"<selected ID>","seconds":3}`. The client must be able to read the returned local file. [GPT-6.3 Astra video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding) uses `video_read` for files. Use the client's video reader or an authorized file handoff. The [live WebRTC API](https://developers.openai.com/api/docs/guides/voice-webrtc) is a separate OpenAI interface. Devbox makes no model API call. The local URL alone does not give a cloud model access to a stream or file.

Use coordinates in the final **native still** for the next action. Video encoding can round odd dimensions to even pixels. If the content has moved, observe again first.

```json
{"action":"drag","observation_id":"<latest ID>","x":100,"y":180,"end_x":420,"end_y":180,"hold_ms":80,"duration_ms":350,"drop_ms":60}
```

## Integration test

On a Linux native test build, install `playwright==1.66.1` in the video environment and install its Chromium headless shell or set `DEVBOX_VIDEO_CHROMIUM` to a local Chromium executable. Run `cpp-mcp/scripts/x11-computer-smoke.mjs` with `DEVBOX_MCP_TEST_BINARY` and `DEVBOX_TEST_VIDEO_PYTHON` set to the absolute server and Python paths. The test owns its Xvfb display, target window and MCP server. It verifies MP4 and WebM decoding, frame progression, scaled native input, rejected stale and unauthorized controls, stream resumption and shutdown. The Linux GCC pull request workflow runs this test.
