const get = selector => document.querySelector(selector);
const video = get('video'), still = get('img'), status = get('#status');
const message = get('#message'), hint = get('#hint'), size = get('#size');
const control = get('#control'), stop = get('#stop'), mode = get('#mode'), save = get('#save');
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
const peer = new RTCPeerConnection({iceServers: []});
let owned = false, ended = false, busy = false, allowed = false, ticket, stroke, recorder;
let lastFrame = performance.now(), frames = 0;
const canRecord = window.MediaRecorder?.isTypeSupported('video/webm;codecs=vp8');

async function post(operation, payload = {}) {
  const response = await fetch('/' + operation, {
    method: 'POST', keepalive: operation === 'close',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error('Session refused or no longer current.');
  return response.json();
}

function end(reason, notify = true) {
  if (ended) return;
  ended = true;
  stroke = null;
  clearInterval(watchdog);
  if (owned && notify) post('close').catch(() => {});
  if (recorder?.state === 'recording') recorder.stop();
  peer.close();
  video.srcObject = null;
  still.removeAttribute('src');
  video.hidden = still.hidden = control.hidden = mode.hidden = save.hidden = true;
  stop.disabled = true;
  status.textContent = 'Ended';
  status.removeAttribute('data-live');
  message.hidden = false;
  message.textContent = reason;
  hint.textContent = 'No active session';
}

function live() {
  ticket = null;
  lastFrame = performance.now();
  still.hidden = mode.hidden = true;
  still.removeAttribute('src');
  video.hidden = false;
  message.hidden = true;
  control.hidden = !allowed;
  control.textContent = 'Freeze & control';
  save.hidden = !canRecord;
  size.textContent = video.videoWidth + ' × ' + video.videoHeight + ' · WebRTC';
  hint.textContent = allowed ? 'Freeze the image to use the pointer.' : 'View only · No audio';
  status.textContent = 'Live';
  status.setAttribute('data-live', '');
}

// A peer can stay connected when the capture source stalls. Never leave
// an old picture marked live or silently reconnect after losing the target.
const watchdog = setInterval(() => {
  const count = video.getVideoPlaybackQuality().totalVideoFrames;
  if (count !== frames || ticket || busy || document.hidden) {
    frames = count;
    lastFrame = performance.now();
  } else if (performance.now() - lastFrame > 12000) {
    end('No recent frames. Check the window and open a fresh session.');
  }
}, 1000);

async function change(operation, args = {}) {
  if (busy || ended) return;
  // A held pointer must never borrow the next still's control ticket.
  stroke = null;
  busy = control.disabled = mode.disabled = save.disabled = true;
  try {
    const result = await post(operation, {...args, ticket});
    if (ended) return;
    if (operation === 'resume') return live();
    still.src = result.image;
    await still.decode();
    if (ended) return;
    ticket = result.ticket;
    video.hidden = save.hidden = true;
    still.hidden = mode.hidden = false;
    control.textContent = 'Resume live';
    status.textContent = 'Control';
    status.removeAttribute('data-live');
    size.textContent = still.naturalWidth + ' × ' + still.naturalHeight + ' · Snapshot';
    hint.textContent = 'Use the pointer or scroll. Each action refreshes the image.';
  } catch {
    end('Control stopped. Input may have occurred. Observe the window again before retrying.', false);
  } finally {
    busy = control.disabled = mode.disabled = save.disabled = false;
  }
}

function point(event) {
  const r = still.getBoundingClientRect();
  const x = Math.floor((event.clientX - r.left) * still.naturalWidth / r.width);
  const y = Math.floor((event.clientY - r.top) * still.naturalHeight / r.height);
  if (x >= 0 && y >= 0 && x < still.naturalWidth && y < still.naturalHeight) return {x, y};
}

still.oncontextmenu = event => event.preventDefault();
still.onpointerdown = event => {
  if (busy || !ticket || stroke || !event.isPrimary || event.button !== 0) return;
  const start = point(event);
  if (!start) return;
  still.setPointerCapture(event.pointerId);
  stroke = {id: event.pointerId, start: event.timeStamp, path: [start], threshold: null, ticket};
};
still.onpointermove = event => {
  if (stroke?.id !== event.pointerId) return;
  const p = point(event);
  if (!p) { stroke = null; return; }
  const last = stroke.path.at(-1);
  if (p.x === last.x && p.y === last.y) return;
  // Keep the first point that made this a drag, even after multiple
  // reductions and a return to the starting pixel.
  const origin = stroke.path[0];
  if (!stroke.threshold && Math.hypot(p.x - origin.x, p.y - origin.y) >= 4) stroke.threshold = p;
  if (stroke.path.length >= 255)
    stroke.path = stroke.path.filter((sample, i) => i % 2 === 0 || sample === stroke.threshold);
  stroke.path.push(p);
};
still.onlostpointercapture = still.onpointercancel = event => {
  if (stroke?.id === event.pointerId) stroke = null;
};
mode.onchange = window.onresize = window.onblur = () => { stroke = null; };
still.onpointerup = event => {
  if (stroke?.id !== event.pointerId) return;
  const {path, start, threshold, ticket: original} = stroke;
  stroke = null;
  if (original !== ticket) return;
  const p = point(event);
  if (!p) return;
  path.push(p);
  const moved = threshold !== null || Math.hypot(p.x - path[0].x, p.y - path[0].y) >= 4;
  if (moved) {
    if (mode.value === 'click')
      change('input', {action: 'drag', path, duration_ms: Math.min(5000, Math.max(100, Math.round(event.timeStamp - start)))});
  } else {
    const right = mode.value === 'right';
    change('input', {action: right ? 'click' : mode.value, button: right ? 'right' : 'left', ...p});
  }
};
still.addEventListener('wheel', event => {
  event.preventDefault();
  const p = point(event);
  if (ticket && !stroke && p && event.deltaY) change('input', {action: 'scroll', ...p, scroll_y: Math.sign(event.deltaY)});
}, {passive: false});

save.onclick = () => {
  const chunks = [];
  recorder = new MediaRecorder(video.srcObject, {mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 2500000});
  recorder.ondataavailable = event => chunks.push(event.data);
  recorder.onstop = () => {
    if (ended) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(chunks, {type: 'video/webm'}));
    a.download = 'devbox-window.webm';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    save.disabled = control.disabled = false;
    save.textContent = 'Save 5s clip';
  };
  recorder.start();
  save.disabled = control.disabled = true;
  save.textContent = 'Recording…';
  setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 5000);
};
control.onclick = () => change(ticket ? 'resume' : 'freeze');
stop.onclick = () => end('Session closed.');
window.onpagehide = () => end('Session closed.');
peer.onconnectionstatechange = () => {
  if (['failed','closed','disconnected'].includes(peer.connectionState)) end('Connection ended. Open a fresh session.', false);
};
peer.ontrack = event => {
  video.srcObject = new MediaStream([event.track]);
  event.track.onended = () => end('Video ended.', false);
};
video.onloadeddata = () => { if (!ended) live(); };
try {
  if (!token) throw new Error();
  const offer = await post('offer');
  owned = true;
  allowed = offer.control;
  await peer.setRemoteDescription(offer);
  const answer = await peer.createAnswer();
  await peer.setLocalDescription(answer);
  await post('answer', {sdp: answer.sdp});
} catch {
  end('Unable to connect. Open a fresh viewer link from Devbox.');
}
