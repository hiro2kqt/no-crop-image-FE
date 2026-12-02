import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import './FrameExtractor.css';
import {
  uploadFileWithChunks,
  openVideo,
  startVideoOverview,
  startVideoProxy,
  waitVideoJob,
  fetchVideoFrame,
  deleteVideo,
} from '../services/api';

/*
 * Frame Extractor
 * 1. Pick a video and choose a segment (start / end).
 * 2. Build a "compact" proxy of the segment: every presented frame is captured
 *    at low resolution (JPEG blobs) so scrubbing is instant and smooth.
 * 3. Scrub frame-by-frame over the proxy. When the scrubber rests, the exact
 *    frame is decoded from the ORIGINAL video at full resolution.
 * 4. Capture exports that full-resolution frame as an image.
 *
 * Two decoding modes:
 *  - local:  the browser decodes the original file itself (no upload).
 *  - server: for formats browsers can't decode (10-bit H.264, HEVC on some
 *            platforms, ProRes...). The file is uploaded once; ffmpeg makes an
 *            8-bit proxy for scrubbing and extracts frames from the original
 *            (optionally as 16-bit PNG, HDR tone-mapped to SDR).
 */

const MAX_SEGMENT = 120; // seconds — keeps proxy memory reasonable
const PROXY_SIZES = [360, 480, 720];
const BUILD_SPEEDS = [1, 2, 4];
const ZOOM_MIN = 1;
const ZOOM_MAX = 10;
const ZOOM_FACTOR = 1.2;
const BITMAP_CACHE_SIZE = 60;
const HD_DELAY_LOCAL_MS = 150;
const HD_DELAY_SERVER_MS = 400;

const formatTime = (t) => {
  if (!Number.isFinite(t)) return '00:00.000';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(3).padStart(6, '0')}`;
};

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// The upload API only accepts [a-zA-Z0-9_-. ] file names
const toSafeFilename = (name) => {
  const ext = (/\.[^.]+$/.exec(name)?.[0] || '.mp4').toLowerCase();
  const base = name
    .replace(/\.[^.]+$/, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9_\-. ]/g, '_')
    .replace(/\.{2,}/g, '.')
    .slice(0, 80) || 'video';
  return base + ext;
};

function waitFor(el, event, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs ? setTimeout(() => { cleanup(); reject(new Error('timeout')); }, timeoutMs) : null;
    const ok = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('Video error')); };
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(event, ok);
      el.removeEventListener('error', fail);
    };
    el.addEventListener(event, ok);
    el.addEventListener('error', fail);
  });
}

function seekTo(video, t, timeoutMs) {
  const p = waitFor(video, 'seeked', timeoutMs);
  video.currentTime = t;
  return p;
}

async function loadSource(video, url) {
  const p = waitFor(video, 'loadedmetadata', 30000);
  video.src = url;
  video.load();
  await p;
}

/** Can this browser decode the file? Resolves metadata or null. */
async function probeLocal(url) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  try {
    await loadSource(v, url);
    if (!v.videoWidth || !v.videoHeight || !Number.isFinite(v.duration)) return null;
    await seekTo(v, Math.min(0.1, v.duration / 2), 6000);
    if (v.readyState < 2) return null;
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    c.getContext('2d').drawImage(v, 0, 0, 2, 2);
    return { duration: v.duration, width: v.videoWidth, height: v.videoHeight };
  } catch {
    return null;
  } finally {
    v.removeAttribute('src');
    v.load();
  }
}

function estimateFrameDuration(frames) {
  if (frames.length < 2) return 1 / 30;
  const diffs = [];
  for (let i = 1; i < frames.length; i++) diffs.push(frames[i].t - frames[i - 1].t);
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (!median) return 1 / 30;
  // mediaTime is often rounded to ms, so average the regular intervals
  // (ignoring gaps from dropped frames) instead of using the median directly
  const regular = diffs.filter((d) => d < median * 1.5);
  return regular.reduce((a, b) => a + b, 0) / regular.length;
}

function FrameExtractor() {
  // Source video
  const [videoFile, setVideoFile] = useState(null);
  const [blobUrl, setBlobUrl] = useState(null);
  const [playerSrc, setPlayerSrc] = useState(null);
  const [meta, setMeta] = useState(null); // { duration, width, height, codec?, bitDepth?, hdr? }
  const [mode, setMode] = useState('local'); // local | server
  const [serverId, setServerId] = useState(null);
  const [stage, setStage] = useState('empty'); // empty | checking | preparing | select | building | scrub
  const [prep, setPrep] = useState({ label: '', percent: 0 });
  const [error, setError] = useState(null);
  const [isDragging, setIsDragging] = useState(false);

  // Segment + proxy options
  const [segStart, setSegStart] = useState(0);
  const [segEnd, setSegEnd] = useState(0);
  const [proxyHeight, setProxyHeight] = useState(480);
  const [buildSpeed, setBuildSpeed] = useState(1);
  const [buildProgress, setBuildProgress] = useState({ label: '', frames: 0, percent: 0 });

  // Scrubbing
  const [frames, setFrames] = useState([]); // [{ t, blob }]  t = time in the ORIGINAL file
  const [frameDur, setFrameDur] = useState(1 / 30);
  const [idx, setIdx] = useState(0);
  const [hdIndex, setHdIndex] = useState(-1);

  // Viewer zoom / pan
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });

  // Captures
  const [format, setFormat] = useState('png');
  const [shots, setShots] = useState([]);
  const [capturing, setCapturing] = useState(false);

  const fileInputRef = useRef(null);
  const playerRef = useRef(null); // visible player for picking the segment
  const workRef = useRef(null); // hidden video: proxy build (+ HD frames in local mode)
  const proxyCanvasRef = useRef(null);
  const hdCanvasRef = useRef(null);
  const stageRef = useRef(null);
  const abortRef = useRef(false); // cancels building / server preparation
  const loadTokenRef = useRef(0);
  const bitmapCacheRef = useRef(new Map());
  const drawTokenRef = useRef(0);
  const hdJobRef = useRef(Promise.resolve());
  const hdAbortRef = useRef(null);
  const dragRef = useRef(null);
  const dragCounterRef = useRef(0);
  const shotsRef = useRef([]);
  const serverIdRef = useRef(null);

  useEffect(() => {
    shotsRef.current = shots;
  }, [shots]);
  useEffect(() => {
    serverIdRef.current = serverId;
  }, [serverId]);

  // ---------- helpers ----------

  const clearBitmapCache = () => {
    bitmapCacheRef.current.forEach((p) => p.then((b) => b.close?.()).catch(() => {}));
    bitmapCacheRef.current.clear();
  };

  const resetViewer = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const dropServerSession = () => {
    if (serverIdRef.current) deleteVideo(serverIdRef.current);
    serverIdRef.current = null;
    setServerId(null);
  };

  // Cleanup on unmount / page close
  useEffect(() => {
    const onHide = () => {
      if (serverIdRef.current) deleteVideo(serverIdRef.current);
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      onHide();
      clearBitmapCache();
      shotsRef.current.forEach((s) => URL.revokeObjectURL(s.url));
    };
  }, []);

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  // ---------- file selection ----------

  const applyMeta = (m) => {
    setMeta(m);
    setSegStart(0);
    setSegEnd(Math.min(m.duration, 10));
  };

  const loadFile = async (file) => {
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|mov|m4v|mkv|webm|avi|mts|m2ts|ts|3gp|mxf)$/i.test(file.name)) {
      setError('Please choose a video file');
      return;
    }
    const token = ++loadTokenRef.current;
    abortRef.current = true;
    dropServerSession();
    clearBitmapCache();
    setError(null);
    setFrames([]);
    setHdIndex(-1);
    setMeta(null);
    setMode('local');
    resetViewer();

    const url = URL.createObjectURL(file);
    setVideoFile(file);
    setBlobUrl(url);
    setStage('checking');

    const local = await probeLocal(url);
    if (token !== loadTokenRef.current) return;
    if (local) {
      applyMeta(local);
      setPlayerSrc(url);
      await loadSource(workRef.current, url).catch(() => {});
      if (token !== loadTokenRef.current) return;
      setStage('select');
    } else {
      startServerMode(file, token);
    }
  };

  // Upload to the API and let ffmpeg handle decoding
  const startServerMode = async (file, token = ++loadTokenRef.current) => {
    abortRef.current = false;
    playerRef.current?.pause();
    setMode('server');
    setError(null);
    setStage('preparing');
    setPrep({ label: 'Uploading', percent: 0 });
    try {
      const safeName = toSafeFilename(file.name);
      const { uploadId } = await uploadFileWithChunks(
        file,
        (percent) => setPrep({ label: 'Uploading', percent }),
        safeName,
        () => abortRef.current || token !== loadTokenRef.current
      );
      if (token !== loadTokenRef.current) return;
      setPrep({ label: 'Reading video', percent: 100 });
      const info = await openVideo(uploadId, safeName);
      serverIdRef.current = info.id;
      setServerId(info.id);
      if (token !== loadTokenRef.current) return;
      applyMeta(info);

      const job = await startVideoOverview(info.id);
      const { url } = await waitVideoJob(
        info.id,
        job.jobId,
        (percent, status) => setPrep({ label: status === 'queued' ? 'Waiting in queue' : 'Creating overview', percent }),
        () => abortRef.current || token !== loadTokenRef.current
      );
      if (token !== loadTokenRef.current) return;
      setPlayerSrc(url);
      setStage('select');
    } catch (err) {
      if (token !== loadTokenRef.current) return;
      setError(err.message === 'Cancelled' ? null : err.message || 'Server processing failed');
      setStage('empty');
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) loadFile(file);
  };

  // ---------- segment selection ----------

  const segLength = Math.max(0, segEnd - segStart);
  const segmentValid = meta && segLength > 0 && segLength <= MAX_SEGMENT;

  const setStartHere = () => {
    const t = playerRef.current?.currentTime ?? 0;
    setSegStart(t);
    if (segEnd <= t) setSegEnd(Math.min(meta.duration, t + 5));
  };

  const setEndHere = () => {
    const t = playerRef.current?.currentTime ?? 0;
    setSegEnd(t);
    if (segStart >= t) setSegStart(Math.max(0, t - 5));
  };

  const previewSegment = async () => {
    const p = playerRef.current;
    if (!p) return;
    await seekTo(p, segStart).catch(() => {});
    p.play();
  };

  // Stop the preview player at the segment end
  const handlePlayerTime = () => {
    const p = playerRef.current;
    if (p && !p.paused && p.currentTime >= segEnd && p.currentTime - segEnd < 0.5) p.pause();
  };

  // ---------- build compact proxy ----------

  /**
   * Play `video` from `start` to `end` (its own timeline) and keep a small JPEG
   * of every presented frame. `offset` maps that timeline to the original file.
   */
  const captureFrames = async (video, start, end, offset) => {
    const ph = Math.min(proxyHeight, video.videoHeight);
    const pw = Math.max(2, Math.round((video.videoWidth * ph) / video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = pw;
    canvas.height = ph;
    const ctx = canvas.getContext('2d');
    const collected = [];
    const encodes = [];

    video.pause();
    video.muted = true;
    video.playbackRate = buildSpeed;

    try {
      await new Promise((resolve, reject) => {
        let lastT = -1;
        let handle = null;
        let done = false;

        const finish = () => {
          if (done) return;
          done = true;
          video.pause();
          video.removeEventListener('ended', finish);
          if (handle !== null) video.cancelVideoFrameCallback(handle);
          resolve();
        };

        const onFrame = (_now, frameMeta) => {
          if (abortRef.current) return finish();
          const t = frameMeta.mediaTime;
          if (t > end + 1e-4) return finish();
          if (t >= start - 1e-3 && t !== lastT) {
            lastT = t;
            ctx.drawImage(video, 0, 0, pw, ph);
            const entry = { t: t + offset, blob: null };
            collected.push(entry);
            // toBlob snapshots the canvas synchronously, so reusing it is safe
            encodes.push(
              new Promise((r) =>
                canvas.toBlob((b) => { entry.blob = b; r(); }, 'image/jpeg', 0.82)
              )
            );
            setBuildProgress({
              label: 'Building preview',
              frames: collected.length,
              percent: Math.min(100, Math.round(((t - start) / Math.max(end - start, 1e-6)) * 100)),
            });
          }
          handle = video.requestVideoFrameCallback(onFrame);
        };

        // Move away from the start first: seeking to the frame that is already
        // displayed would not present a new frame, so its callback would never fire.
        const away = start + 0.5 < video.duration ? start + 0.5 : Math.max(0, start - 0.5);
        video.addEventListener('ended', finish);
        seekTo(video, away)
          .then(() => {
            handle = video.requestVideoFrameCallback(onFrame);
            return seekTo(video, start);
          })
          .then(() => video.play())
          .catch((err) => {
            if (!done) {
              done = true;
              reject(err);
            }
          });
      });
      await Promise.all(encodes);

      // Fill frames dropped during playback by seeking to them one by one
      const fd = estimateFrameDuration(collected);
      const filled = [];
      for (let k = 1; k < collected.length && !abortRef.current; k++) {
        const gap = collected[k].t - collected[k - 1].t;
        const missing = Math.round(gap / fd) - 1;
        for (let m = 1; m <= missing && missing < 600; m++) {
          if (abortRef.current) break;
          const t = collected[k - 1].t - offset + m * fd;
          await seekTo(video, t + fd * 0.3, 5000);
          ctx.drawImage(video, 0, 0, pw, ph);
          const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
          if (blob) filled.push({ t: t + offset, blob });
          setBuildProgress({ label: 'Filling dropped frames', frames: collected.length + filled.length, percent: 100 });
        }
      }
      if (filled.length) {
        collected.push(...filled);
        collected.sort((a, b) => a.t - b.t);
      }
    } finally {
      video.pause();
      video.playbackRate = 1;
    }
    return collected.filter((f) => f.blob);
  };

  const buildProxy = async () => {
    const video = workRef.current;
    if (!video || !segmentValid) return;
    if (typeof video.requestVideoFrameCallback !== 'function') {
      setError('Your browser does not support requestVideoFrameCallback. Please use a recent Chrome, Edge, Safari or Firefox.');
      return;
    }

    playerRef.current?.pause();
    clearBitmapCache();
    abortRef.current = false;
    setError(null);
    setStage('building');
    setBuildProgress({ label: mode === 'server' ? 'Preparing on server' : 'Building preview', frames: 0, percent: 0 });

    try {
      let result;
      if (mode === 'server') {
        const job = await startVideoProxy(serverId, segStart, segEnd, proxyHeight);
        const { url, start } = await waitVideoJob(
          serverId,
          job.jobId,
          (percent, status) =>
            setBuildProgress({ label: status === 'queued' ? 'Waiting in queue' : 'Preparing on server', frames: 0, percent }),
          () => abortRef.current
        );
        await loadSource(video, url);
        // The proxy starts exactly on the first frame at/after `start`
        result = await captureFrames(video, 0, segEnd - start + 1e-3, start);
      } else {
        result = await captureFrames(video, segStart, segEnd, 0);
      }

      if (abortRef.current) {
        setStage('select');
        return;
      }
      if (result.length === 0) throw new Error('No frames could be captured from this segment');

      setFrames(result);
      setFrameDur(estimateFrameDuration(result));
      setIdx(0);
      setHdIndex(-1);
      resetViewer();
      setStage('scrub');
    } catch (err) {
      setError(err.message === 'Cancelled' ? null : err.message || 'Failed to build preview');
      setStage('select');
    }
  };

  const cancelBuild = () => {
    abortRef.current = true;
  };

  // ---------- proxy frame drawing ----------

  const getBitmap = (i) => {
    const cache = bitmapCacheRef.current;
    if (cache.has(i)) {
      const p = cache.get(i);
      cache.delete(i);
      cache.set(i, p); // refresh LRU position
      return p;
    }
    const p = createImageBitmap(frames[i].blob);
    cache.set(i, p);
    while (cache.size > BITMAP_CACHE_SIZE) {
      const [oldKey, oldP] = cache.entries().next().value;
      cache.delete(oldKey);
      oldP.then((b) => b.close?.()).catch(() => {});
    }
    return p;
  };

  // Server frames are requested slightly before the frame's timestamp:
  // ffmpeg returns the first frame at or after the requested time.
  const serverFrameTime = (i) => frames[i].t - frameDur * 0.3;

  // Show the exact frame from the ORIGINAL video at full resolution.
  // Jobs are serialized because in local mode they share one <video> element.
  const renderHd = (i) => {
    const job = hdJobRef.current.then(async () => {
      const canvas = hdCanvasRef.current;
      if (!canvas || !frames[i]) return;
      let source;
      if (mode === 'server') {
        hdAbortRef.current?.abort();
        const controller = new AbortController();
        hdAbortRef.current = controller;
        const blob = await fetchVideoFrame(serverId, serverFrameTime(i), 'preview', controller.signal);
        source = await createImageBitmap(blob);
      } else {
        const video = workRef.current;
        // Seek slightly into the frame's display interval so the browser shows exactly this frame
        await seekTo(video, frames[i].t + Math.min(frameDur * 0.3, 0.01));
        source = video;
      }
      const w = source.videoWidth || source.width;
      const h = source.videoHeight || source.height;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      canvas.getContext('2d').drawImage(source, 0, 0, w, h);
      source.close?.();
      setHdIndex(i);
    });
    hdJobRef.current = job.catch(() => {});
    return job;
  };

  useEffect(() => {
    if (stage !== 'scrub' || frames.length === 0) return undefined;
    const token = ++drawTokenRef.current;
    const i = idx;
    hdAbortRef.current?.abort();

    getBitmap(i)
      .then((bmp) => {
        if (token !== drawTokenRef.current) return;
        const c = proxyCanvasRef.current;
        if (!c) return;
        if (c.width !== bmp.width || c.height !== bmp.height) {
          c.width = bmp.width;
          c.height = bmp.height;
        }
        try {
          c.getContext('2d').drawImage(bmp, 0, 0);
        } catch {
          /* bitmap evicted meanwhile — a newer draw will follow */
        }
      })
      .catch(() => {});

    // Prefetch neighbours for smooth scrubbing in both directions
    for (let d = 1; d <= 4; d++) {
      if (i + d < frames.length) getBitmap(i + d);
      if (i - d >= 0) getBitmap(i - d);
    }

    const timer = setTimeout(() => {
      if (token === drawTokenRef.current) renderHd(i).catch(() => {});
    }, mode === 'server' ? HD_DELAY_SERVER_MS : HD_DELAY_LOCAL_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, frames, stage]);

  // ---------- capture ----------

  const capture = async () => {
    if (stage !== 'scrub' || capturing || !frames[idx]) return;
    setCapturing(true);
    const i = idx;
    try {
      let blob;
      let w;
      let h;
      if (mode === 'server') {
        blob = await fetchVideoFrame(serverId, serverFrameTime(i), format);
        const bmp = await createImageBitmap(blob);
        w = bmp.width;
        h = bmp.height;
        bmp.close();
      } else {
        await renderHd(i);
        const canvas = hdCanvasRef.current;
        w = canvas.width;
        h = canvas.height;
        // Exported inside the HD queue so no other frame can be drawn in between
        const job = hdJobRef.current.then(
          () => new Promise((resolve) => canvas.toBlob(resolve, format === 'png' ? 'image/png' : 'image/jpeg', 0.95))
        );
        hdJobRef.current = job.catch(() => {});
        blob = await job;
      }
      if (!blob) throw new Error('Failed to export frame');
      const base = (videoFile?.name || 'video').replace(/\.[^.]+$/, '');
      const t = frames[i].t;
      const ext = format === 'jpeg' ? 'jpg' : 'png';
      const name = `${base}_${formatTime(t).replace(/[:.]/g, '-')}${format === 'png16' ? '_16bit' : ''}.${ext}`;
      setShots((prev) => [
        { id: `${Date.now()}-${i}`, url: URL.createObjectURL(blob), name, t, w, h, size: blob.size },
        ...prev,
      ]);
    } catch (err) {
      setError(err.message || 'Capture failed');
    } finally {
      setCapturing(false);
    }
  };

  const removeShot = (id) => {
    setShots((prev) => {
      const s = prev.find((x) => x.id === id);
      if (s) URL.revokeObjectURL(s.url);
      return prev.filter((x) => x.id !== id);
    });
  };

  const downloadShot = (shot) => {
    const a = document.createElement('a');
    a.href = shot.url;
    a.download = shot.name;
    a.click();
  };

  const downloadAll = () => {
    shots.forEach((s, k) => setTimeout(() => downloadShot(s), k * 250));
  };

  // ---------- zoom / pan ----------

  const aspect = meta ? meta.width / meta.height : 16 / 9;
  let fitW = stageSize.w;
  let fitH = fitW / aspect;
  if (fitH > stageSize.h) {
    fitH = stageSize.h;
    fitW = fitH * aspect;
  }

  const clampPan = (p, z) => {
    const mx = (fitW * (z - 1)) / 2;
    const my = (fitH * (z - 1)) / 2;
    return { x: clamp(p.x, -mx, mx), y: clamp(p.y, -my, my) };
  };

  const applyZoom = (z) => {
    const nz = clamp(Math.round(z * 100) / 100, ZOOM_MIN, ZOOM_MAX);
    setZoom(nz);
    setPan((p) => clampPan({ x: (p.x * nz) / zoom, y: (p.y * nz) / zoom }, nz));
  };

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setStageSize({ w: width, h: height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [stage]);

  // Mouse wheel zoom (non-passive so we can preventDefault page scroll)
  const zoomRef = useRef(applyZoom);
  const zoomValueRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = applyZoom;
    zoomValueRef.current = zoom;
  });
  useEffect(() => {
    const el = stageRef.current;
    if (!el || stage !== 'scrub') return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const z = zoomValueRef.current;
      zoomRef.current(e.deltaY < 0 ? z * ZOOM_FACTOR : z / ZOOM_FACTOR);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [stage]);

  const onPointerDown = (e) => {
    if (zoom <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, pan };
  };
  const onPointerMove = (e) => {
    const d = dragRef.current;
    if (!d) return;
    setPan(clampPan({ x: d.pan.x + e.clientX - d.x, y: d.pan.y + e.clientY - d.y }, zoom));
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  // ---------- keyboard ----------

  const keyHandlerRef = useRef(null);
  useEffect(() => {
    keyHandlerRef.current = (e) => {
      if (stage !== 'scrub') return;
      const tag = e.target?.tagName;
      const type = e.target?.type;
      if (tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && type !== 'range')) return;
      const step = e.shiftKey ? 10 : 1;
      switch (e.key) {
        case 'ArrowLeft':
          e.preventDefault();
          setIdx((i) => clamp(i - step, 0, frames.length - 1));
          break;
        case 'ArrowRight':
          e.preventDefault();
          setIdx((i) => clamp(i + step, 0, frames.length - 1));
          break;
        case 'ArrowUp':
          e.preventDefault();
          applyZoom(zoom * ZOOM_FACTOR);
          break;
        case 'ArrowDown':
          e.preventDefault();
          applyZoom(zoom / ZOOM_FACTOR);
          break;
        case 'Enter':
          e.preventDefault();
          capture();
          break;
        case '0':
          resetViewer();
          break;
        default:
      }
    };
  });
  useEffect(() => {
    const onKey = (e) => keyHandlerRef.current?.(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // PNG 16-bit only exists in server mode for >8-bit sources
  useEffect(() => {
    if (format === 'png16' && !(mode === 'server' && meta?.bitDepth > 8)) setFormat('png');
  }, [format, mode, meta]);

  // ---------- render ----------

  const current = frames[idx];
  const frameNumber = current ? Math.round(current.t / frameDur) : 0;
  const isHd = hdIndex === idx;
  const fps = frameDur > 0 ? 1 / frameDur : 0;
  const busy = stage === 'building';
  const formats = [
    { value: 'png', label: 'PNG (lossless)' },
    ...(mode === 'server' && meta?.bitDepth > 8 ? [{ value: 'png16', label: 'PNG 16-bit' }] : []),
    { value: 'jpeg', label: 'JPEG' },
  ];

  return (
    <div className="fx-container">
      {error && (
        <div className="fx-error" role="alert">
          <span>{error}</span>
          <button className="fx-error-close" onClick={() => setError(null)} aria-label="Close">×</button>
        </div>
      )}

      {/* Hidden working video: proxy building (+ full-resolution frames in local mode) */}
      <video ref={workRef} className="fx-work-video" crossOrigin="anonymous" muted playsInline preload="auto" />

      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,.mkv,.mts,.m2ts,.mxf"
        className="fx-file-input"
        onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = ''; }}
      />

      {stage === 'empty' && (
        <div
          className={`fx-drop ${isDragging ? 'dragging' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onDragEnter={(e) => { e.preventDefault(); dragCounterRef.current++; setIsDragging(true); }}
          onDragLeave={(e) => { e.preventDefault(); if (--dragCounterRef.current <= 0) setIsDragging(false); }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          <div className="fx-drop-icon">▶</div>
          <div className="fx-drop-title">Choose a video</div>
          <div className="fx-drop-hint">
            Click or drop a video here. Frames are extracted at original quality. Formats your browser can't
            play (10-bit, HEVC, ProRes…) are processed on the server.
          </div>
        </div>
      )}

      {(stage === 'checking' || stage === 'preparing') && (
        <div className="fx-center">
          <div className="fx-center-box">
            <div className="fx-panel-title">{stage === 'checking' ? 'Checking video…' : 'Processing on server'}</div>
            {stage === 'preparing' && (
              <>
                <div className="fx-hint">
                  This video can't be decoded by your browser, so it is handled with ffmpeg on the server.
                </div>
                <div className="fx-progress"><div style={{ width: `${prep.percent}%` }} /></div>
                <div className="fx-hint">{prep.label}… {prep.percent}%</div>
                <button
                  className="fx-secondary"
                  onClick={() => {
                    abortRef.current = true;
                    loadTokenRef.current++;
                    dropServerSession();
                    setStage('empty');
                  }}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {(stage === 'select' || stage === 'building') && (
        <div className="fx-select">
          <div className="fx-player-wrap">
            <video
              ref={playerRef}
              className="fx-player"
              src={playerSrc || undefined}
              crossOrigin={mode === 'server' ? 'anonymous' : undefined}
              controls
              playsInline
              muted={mode === 'server'}
              onTimeUpdate={handlePlayerTime}
            />
          </div>

          <div className="fx-panel">
            <div className="fx-panel-title">1. Choose a segment</div>
            {meta && (
              <div className="fx-meta">
                {videoFile?.name} · {meta.width}×{meta.height} · {formatTime(meta.duration)}
                {meta.codec && ` · ${meta.codec.toUpperCase()} ${meta.bitDepth}-bit${meta.hdr ? ' HDR' : ''}`}
              </div>
            )}
            {mode === 'server' && (
              <div className="fx-note">Server mode: the player shows keyframes only — use it to find the segment.</div>
            )}

            <div className="fx-seg-row">
              <label>Start</label>
              <input
                type="number"
                min={0}
                max={meta?.duration ?? 0}
                step={0.01}
                value={segStart.toFixed(2)}
                onChange={(e) => setSegStart(clamp(parseFloat(e.target.value) || 0, 0, meta?.duration ?? 0))}
                disabled={busy}
              />
              <button onClick={setStartHere} disabled={!meta || busy}>Set to current</button>
            </div>
            <div className="fx-seg-row">
              <label>End</label>
              <input
                type="number"
                min={0}
                max={meta?.duration ?? 0}
                step={0.01}
                value={segEnd.toFixed(2)}
                onChange={(e) => setSegEnd(clamp(parseFloat(e.target.value) || 0, 0, meta?.duration ?? 0))}
                disabled={busy}
              />
              <button onClick={setEndHere} disabled={!meta || busy}>Set to current</button>
            </div>
            <div className={`fx-seg-info ${segLength > MAX_SEGMENT ? 'warn' : ''}`}>
              <span>
                Length: {segLength.toFixed(2)}s
                {segLength > MAX_SEGMENT && ` — max ${MAX_SEGMENT}s per segment`}
              </span>
              <button
                onClick={() => meta && setSegEnd(Math.min(meta.duration, segStart + MAX_SEGMENT))}
                disabled={!meta || busy}
                title={`Extend the end to the maximum (${MAX_SEGMENT}s or the end of the video)`}
              >
                Max duration
              </button>
            </div>
            <button className="fx-link-btn" onClick={previewSegment} disabled={!segmentValid || busy}>
              ▶ Play segment
            </button>

            <div className="fx-panel-title">2. Scrub preview</div>
            <div className="fx-option">
              <label>Preview quality</label>
              <div className="fx-chips">
                {PROXY_SIZES.map((s) => (
                  <button
                    key={s}
                    className={`fx-chip ${proxyHeight === s ? 'active' : ''}`}
                    onClick={() => setProxyHeight(s)}
                    disabled={busy}
                  >
                    {s}p
                  </button>
                ))}
              </div>
            </div>
            <div className="fx-option">
              <label>Build speed</label>
              <div className="fx-chips">
                {BUILD_SPEEDS.map((s) => (
                  <button
                    key={s}
                    className={`fx-chip ${buildSpeed === s ? 'active' : ''}`}
                    onClick={() => setBuildSpeed(s)}
                    disabled={busy}
                  >
                    {s}×
                  </button>
                ))}
              </div>
              <div className="fx-hint">1× captures every frame. Faster speeds may skip frames on slow machines.</div>
            </div>

            {busy ? (
              <div className="fx-building">
                <div className="fx-progress"><div style={{ width: `${buildProgress.percent}%` }} /></div>
                <div className="fx-hint">
                  {buildProgress.label}… {buildProgress.frames > 0 && `${buildProgress.frames} frames `}({buildProgress.percent}%).
                  Keep this tab visible.
                </div>
                <button className="fx-secondary" onClick={cancelBuild}>Cancel</button>
              </div>
            ) : (
              <button className="fx-primary" onClick={buildProxy} disabled={!segmentValid}>
                Build preview
              </button>
            )}
            {mode === 'local' && !busy && (
              <button className="fx-link-btn" onClick={() => startServerMode(videoFile)}>
                Process on server instead (ffmpeg)
              </button>
            )}
            <button className="fx-link-btn" onClick={() => fileInputRef.current?.click()} disabled={busy}>
              Choose another video
            </button>
          </div>
        </div>
      )}

      {stage === 'scrub' && (
        <div className="fx-scrub">
          <div className="fx-viewer">
            <div
              ref={stageRef}
              className={`fx-stage ${zoom > 1 ? 'zoomed' : ''}`}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onDoubleClick={resetViewer}
            >
              <div
                className="fx-frame"
                style={{
                  width: fitW,
                  height: fitH,
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                }}
              >
                <canvas ref={proxyCanvasRef} className="fx-canvas" />
                <canvas ref={hdCanvasRef} className="fx-canvas" style={{ opacity: isHd ? 1 : 0 }} />
              </div>
              <div className={`fx-badge ${isHd ? 'hd' : ''}`}>{isHd ? 'ORIGINAL' : 'PREVIEW'}</div>
            </div>

            <div className="fx-timeline">
              <button className="fx-step" onClick={() => setIdx((i) => clamp(i - 1, 0, frames.length - 1))} title="Previous frame (←)">◀</button>
              <input
                type="range"
                className="fx-scrubber"
                min={0}
                max={frames.length - 1}
                step={1}
                value={idx}
                onChange={(e) => setIdx(Number(e.target.value))}
              />
              <button className="fx-step" onClick={() => setIdx((i) => clamp(i + 1, 0, frames.length - 1))} title="Next frame (→)">▶</button>
            </div>
            <div className="fx-timecode">
              <span>{formatTime(current?.t)}</span>
              <span>Frame #{frameNumber} · {idx + 1}/{frames.length}</span>
              <span>{fps.toFixed(2)} fps</span>
            </div>
          </div>

          <div className="fx-panel">
            <div className="fx-panel-title">Zoom</div>
            <div className="fx-zoom">
              <button className="fx-step" onClick={() => applyZoom(zoom / ZOOM_FACTOR)} title="Zoom out (↓)">−</button>
              <input
                type="range"
                className="fx-zoom-slider"
                min={ZOOM_MIN}
                max={ZOOM_MAX}
                step={0.05}
                value={zoom}
                onChange={(e) => applyZoom(Number(e.target.value))}
              />
              <button className="fx-step" onClick={() => applyZoom(zoom * ZOOM_FACTOR)} title="Zoom in (↑)">+</button>
              <span className="fx-zoom-value">{zoom.toFixed(2)}×</span>
            </div>

            <div className="fx-panel-title">Capture</div>
            <div className="fx-chips">
              {formats.map((f) => (
                <button
                  key={f.value}
                  className={`fx-chip ${format === f.value ? 'active' : ''}`}
                  onClick={() => setFormat(f.value)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            {mode === 'server' && meta?.hdr && (
              <div className="fx-note">HDR video: frames are tone-mapped to SDR (BT.709).</div>
            )}
            <button className="fx-primary" onClick={capture} disabled={capturing}>
              {capturing ? 'Capturing…' : `Capture frame (${meta?.width}×${meta?.height})`}
            </button>

            <div className="fx-keys">
              <div><kbd>←</kbd><kbd>→</kbd> previous / next frame (<kbd>Shift</kbd> = 10)</div>
              <div><kbd>↑</kbd><kbd>↓</kbd> zoom in / out, <kbd>0</kbd> reset</div>
              <div><kbd>Enter</kbd> capture · drag to pan · wheel to zoom</div>
            </div>

            {shots.length > 0 && (
              <>
                <div className="fx-panel-title fx-shots-title">
                  Captured ({shots.length})
                  <button className="fx-link-btn" onClick={downloadAll}>Download all</button>
                </div>
                <div className="fx-shots">
                  {shots.map((s) => (
                    <div key={s.id} className="fx-shot">
                      <img src={s.url} alt={s.name} />
                      <div className="fx-shot-info">
                        <div className="fx-shot-time">{formatTime(s.t)}</div>
                        <div className="fx-shot-size">{s.w}×{s.h} · {(s.size / 1024 / 1024).toFixed(2)} MB</div>
                      </div>
                      <div className="fx-shot-actions">
                        <button onClick={() => downloadShot(s)} title="Download">⬇</button>
                        <button onClick={() => removeShot(s.id)} title="Remove">×</button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="fx-footer-actions">
              <button className="fx-secondary" onClick={() => { setStage('select'); setHdIndex(-1); }}>Change segment</button>
              <button className="fx-secondary" onClick={() => fileInputRef.current?.click()}>New video</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default FrameExtractor;
