import http from "node:http";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT || 3001);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const POT_SERVER_URL = process.env.POT_SERVER_URL || "";
const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const YTDLP_COOKIES_PATH = process.env.YTDLP_COOKIES_PATH || "";
const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours (googlevideo URLs expire in ~6h)
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

const MIME_BY_EXT = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  webm: "audio/webm",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
};

const streamCache = new Map();
const inFlight = new Map();

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Range, Content-Length, Accept-Ranges, Content-Type"
  );
}

function sendJson(res, status, data) {
  setCors(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function buildUpstreamHeaders(rawHeaders, rangeHeader) {
  const headers = {};
  const allowed = new Set(["user-agent", "referer", "accept", "origin"]);
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (allowed.has(key.toLowerCase()) && typeof value === "string") {
        headers[key] = value;
      }
    }
  }
  if (rangeHeader) {
    headers["Range"] = rangeHeader;
  }
  return headers;
}

async function resolveAudio(videoId, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = streamCache.get(videoId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached;
    }
  }

  if (inFlight.has(videoId)) {
    return inFlight.get(videoId);
  }

  const job = (async () => {
    const args = [
      "--no-playlist",
      "--no-warnings",
      "--dump-single-json",
      "--js-runtimes",
      "node",
      "-f",
      "ba[ext=m4a][protocol=https]/ba[ext=m4a][protocol=http]/ba[protocol=https]/ba[protocol=http]/ba[ext=m4a]/ba",
    ];

    if (POT_SERVER_URL) {
      args.push(
        "--extractor-args",
        `youtubepot-bgutilhttp:base_url=${POT_SERVER_URL}`
      );
    }

    if (YTDLP_COOKIES_PATH) {
      args.push("--cookies", YTDLP_COOKIES_PATH);
    }

    args.push(`https://www.youtube.com/watch?v=${videoId}`);

    let stdout;
    try {
      const result = await execFileAsync(YTDLP_BIN, args, {
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      stdout = result.stdout;
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || "yt-dlp failed");
      throw new Error(stderr.trim().split("\n").slice(-3).join(" | "));
    }

    const info = JSON.parse(stdout);
    const url = info.url;
    const protocol = String(info.protocol || "");

    if (!url) {
      throw new Error("No direct audio stream URL returned by yt-dlp.");
    }
    if (protocol.includes("m3u8") || protocol.includes("dash")) {
      throw new Error(
        `Unsupported segmented stream protocol (${protocol}); no progressive audio URL found.`
      );
    }

    const ext = String(info.ext || "m4a").toLowerCase();
    const entry = {
      videoId,
      url,
      httpHeaders: info.http_headers || {},
      ext,
      mimeType: MIME_BY_EXT[ext] || "audio/mp4",
      title: info.title || videoId,
      author: info.uploader || info.channel || "",
      duration: Number(info.duration || 0),
      thumbnail:
        info.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };

    streamCache.set(videoId, entry);
    return entry;
  })();

  inFlight.set(videoId, job);
  try {
    return await job;
  } finally {
    inFlight.delete(videoId);
  }
}

async function handleAudioProxy(req, res, videoId, isHead) {
  let attempt = 0;

  while (attempt < 2) {
    let entry;
    try {
      entry = await resolveAudio(videoId, attempt > 0);
    } catch (err) {
      sendJson(res, 502, {
        error: "Failed to resolve audio stream",
        detail: err.message,
      });
      return;
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);

    const rangeHeader = isHead ? "bytes=0-0" : req.headers.range;
    let upstream;

    try {
      upstream = await fetch(entry.url, {
        method: "GET",
        headers: buildUpstreamHeaders(entry.httpHeaders, rangeHeader),
        signal: controller.signal,
      });
    } catch (err) {
      res.off("close", onClose);
      if (controller.signal.aborted) return;
      sendJson(res, 502, {
        error: "Upstream audio fetch failed",
        detail: err.message,
      });
      return;
    }

    // Cached googlevideo URL expired or rotated — refresh once
    if ((upstream.status === 403 || upstream.status === 410) && attempt === 0) {
      res.off("close", onClose);
      upstream.body?.cancel().catch(() => {});
      streamCache.delete(videoId);
      attempt += 1;
      continue;
    }

    if (!upstream.ok && upstream.status !== 206) {
      res.off("close", onClose);
      upstream.body?.cancel().catch(() => {});
      sendJson(res, 502, {
        error: `Upstream returned HTTP ${upstream.status}`,
      });
      return;
    }

    setCors(res);
    const outHeaders = {
      "Content-Type": entry.mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };

    if (isHead) {
      const contentRange = upstream.headers.get("content-range");
      const totalMatch = contentRange && contentRange.match(/\/(\d+)$/);
      if (totalMatch) {
        outHeaders["Content-Length"] = totalMatch[1];
      } else {
        const len = upstream.headers.get("content-length");
        if (len && upstream.status === 200) outHeaders["Content-Length"] = len;
      }
      res.off("close", onClose);
      upstream.body?.cancel().catch(() => {});
      res.writeHead(200, outHeaders);
      res.end();
      return;
    }

    const contentLength = upstream.headers.get("content-length");
    const contentRange = upstream.headers.get("content-range");
    if (contentLength) outHeaders["Content-Length"] = contentLength;
    if (contentRange) outHeaders["Content-Range"] = contentRange;

    res.writeHead(upstream.status, outHeaders);

    if (!upstream.body) {
      res.off("close", onClose);
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", () => {
      res.off("close", onClose);
      if (!res.destroyed) res.destroy();
    });
    res.on("finish", () => res.off("close", onClose));
    nodeStream.pipe(res);
    return;
  }
}

const TEST_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>SanTube Background Audio Test</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 16px calc(24px + env(safe-area-inset-bottom));
      background: #0f0f0f;
      color: #f1f1f1;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 480px;
      margin: 0 auto;
      background: #1a1a1a;
      border: 1px solid #2c2c2c;
      border-radius: 16px;
      padding: 18px;
    }
    h1 { font-size: 18px; margin: 0 0 6px; }
    p.sub { font-size: 13px; color: #aaa; margin: 0 0 16px; line-height: 1.4; }
    .row { display: flex; gap: 8px; }
    input {
      flex: 1;
      min-width: 0;
      background: #0f0f0f;
      color: #fff;
      border: 1px solid #3a3a3a;
      border-radius: 10px;
      padding: 11px 12px;
      font-size: 14px;
    }
    button {
      background: #ff0000;
      color: #fff;
      border: 0;
      border-radius: 10px;
      padding: 11px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    button:disabled { opacity: 0.55; }
    .meta {
      display: none;
      align-items: center;
      gap: 12px;
      margin-top: 16px;
    }
    .meta img {
      width: 64px;
      height: 48px;
      object-fit: cover;
      border-radius: 8px;
      background: #000;
      flex-shrink: 0;
    }
    .meta-text { min-width: 0; }
    .title {
      font-size: 14px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .author { font-size: 12px; color: #aaa; margin-top: 2px; }
    audio { width: 100%; margin-top: 16px; }
    .status {
      margin-top: 12px;
      font-size: 13px;
      color: #bbb;
      min-height: 18px;
      word-break: break-word;
    }
    .status.ok { color: #5ce68a; }
    .status.err { color: #ff6b6b; }
  </style>
</head>
<body>
  <div class="card">
    <h1>SanTube Background Audio Test</h1>
    <p class="sub">Paste any YouTube URL or 11-character video ID, tap Play, then leave the browser or lock your phone.</p>
    <form id="form" class="row">
      <input id="input" type="text" placeholder="https://youtu.be/... or video ID" autocomplete="off" />
      <button id="playBtn" type="submit">Play</button>
    </form>
    <div id="meta" class="meta">
      <img id="thumb" alt="" />
      <div class="meta-text">
        <div id="title" class="title"></div>
        <div id="author" class="author"></div>
      </div>
    </div>
    <audio id="audio" controls playsinline preload="metadata"></audio>
    <div id="status" class="status">Ready.</div>
  </div>
  <script>
    (function () {
      var form = document.getElementById("form");
      var input = document.getElementById("input");
      var btn = document.getElementById("playBtn");
      var audio = document.getElementById("audio");
      var meta = document.getElementById("meta");
      var thumb = document.getElementById("thumb");
      var titleEl = document.getElementById("title");
      var authorEl = document.getElementById("author");
      var statusEl = document.getElementById("status");

      function setStatus(msg, cls) {
        statusEl.textContent = msg;
        statusEl.className = "status" + (cls ? " " + cls : "");
      }

      function extractId(raw) {
        var s = (raw || "").trim();
        if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
        var m = s.match(/(?:v=|youtu\\.be\\/|embed\\/|shorts\\/)([a-zA-Z0-9_-]{11})/);
        return m ? m[1] : "";
      }

      function enableAudioSession() {
        try {
          if ("audioSession" in navigator) {
            navigator.audioSession.type = "playback";
          }
        } catch (_) {}
      }

      function wireMediaSession(info) {
        if (!("mediaSession" in navigator)) return;
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: info.title || info.videoId,
            artist: info.author || "SanTube",
            artwork: info.thumbnail
              ? [{ src: info.thumbnail, sizes: "480x360", type: "image/jpeg" }]
              : []
          });
          navigator.mediaSession.setActionHandler("play", function () {
            audio.play().catch(function () {});
          });
          navigator.mediaSession.setActionHandler("pause", function () {
            audio.pause();
          });
          navigator.mediaSession.setActionHandler("seekbackward", function (d) {
            audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10));
          });
          navigator.mediaSession.setActionHandler("seekforward", function (d) {
            var dur = Number.isFinite(audio.duration) ? audio.duration : audio.currentTime + 10;
            audio.currentTime = Math.min(dur, audio.currentTime + (d.seekOffset || 10));
          });
          navigator.mediaSession.setActionHandler("seekto", function (d) {
            if (typeof d.seekTime === "number") audio.currentTime = d.seekTime;
          });
        } catch (_) {}
      }

      audio.addEventListener("playing", function () {
        setStatus("Playing — lock your phone or switch apps now.", "ok");
      });
      audio.addEventListener("error", function () {
        setStatus("Audio playback failed (check server logs / video ID).", "err");
      });
      audio.addEventListener("timeupdate", function () {
        if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          try {
            navigator.mediaSession.setPositionState({
              duration: audio.duration,
              playbackRate: audio.playbackRate || 1,
              position: Math.min(audio.duration, Math.max(0, audio.currentTime))
            });
          } catch (_) {}
        }
      });

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var id = extractId(input.value);
        if (!id) {
          setStatus("Enter a valid YouTube URL or 11-character video ID.", "err");
          return;
        }

        btn.disabled = true;
        enableAudioSession();
        setStatus("Loading audio stream from yt-dlp...", "");

        audio.src = "/audio/" + encodeURIComponent(id);
        audio.load();
        audio.play().catch(function (err) {
          setStatus("Tap the play button on the bar below (" + (err && err.name ? err.name : "blocked") + ").", "");
        });

        fetch("/info/" + encodeURIComponent(id))
          .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
          .then(function (res) {
            if (!res.ok) {
              setStatus((res.j && (res.j.detail || res.j.error)) || "Failed to load info.", "err");
              return;
            }
            thumb.src = res.j.thumbnail || "";
            titleEl.textContent = res.j.title || id;
            authorEl.textContent = res.j.author || "";
            meta.style.display = "flex";
            wireMediaSession(res.j);
          })
          .catch(function (err) {
            setStatus("Info fetch failed: " + err.message, "err");
          })
          .finally(function () {
            btn.disabled = false;
          });
      });
    })();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const method = req.method || "GET";
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  if (method === "OPTIONS") {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/" && method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(TEST_PAGE_HTML);
    return;
  }

  if (pathname === "/health" && method === "GET") {
    sendJson(res, 200, {
      ok: true,
      cachedVideos: streamCache.size,
      potServerConfigured: Boolean(POT_SERVER_URL),
    });
    return;
  }

  const infoMatch = pathname.match(/^\/info\/([^/]+)$/);
  if (infoMatch && method === "GET") {
    const videoId = decodeURIComponent(infoMatch[1]);
    if (!VIDEO_ID_RE.test(videoId)) {
      sendJson(res, 400, { error: "Invalid videoId" });
      return;
    }
    try {
      const entry = await resolveAudio(videoId);
      sendJson(res, 200, {
        videoId: entry.videoId,
        title: entry.title,
        author: entry.author,
        duration: entry.duration,
        ext: entry.ext,
        mimeType: entry.mimeType,
        thumbnail: entry.thumbnail,
      });
    } catch (err) {
      sendJson(res, 502, {
        error: "Failed to fetch video info",
        detail: err.message,
      });
    }
    return;
  }

  const audioMatch = pathname.match(/^\/audio\/([^/]+)$/);
  if (audioMatch && (method === "GET" || method === "HEAD")) {
    const videoId = decodeURIComponent(audioMatch[1]);
    if (!VIDEO_ID_RE.test(videoId)) {
      sendJson(res, 400, { error: "Invalid videoId" });
      return;
    }
    await handleAudioProxy(req, res, videoId, method === "HEAD");
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SanTube audio test server running on http://0.0.0.0:${PORT}`);
});