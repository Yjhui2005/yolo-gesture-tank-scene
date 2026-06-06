const assetPath = (path) =>
  `${import.meta.env.BASE_URL}${path.replace(/^\/+/, "")}`;
const WASM_ROOT = assetPath("vendor/mediapipe/wasm");
const HAND_MODEL = assetPath("vendor/mediapipe/models/hand_landmarker.task");
const TARGET_DETECT_FPS = 22;
const PALM_TRAIL_MS = 460;
const FULL_CIRCLE = Math.PI * 2;

const HAND_CONNECTIONS = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12],
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16],
  [13, 17],
  [17, 18],
  [18, 19],
  [19, 20],
  [0, 17],
];

const EMPTY_INPUT = {
  throttle: 0,
  brake: 0.45,
  steer: 0,
  label: "等待摄像头",
  confidence: 0,
  handVisible: false,
  controlActive: false,
};

const GESTURE_LABELS = {
  standby: "待机",
  noHand: "未识别手骨",
  open: "张掌前进",
  fist: "握拳停车",
  right: "右滑右转",
  left: "左滑左转",
  unknown: "骨架不稳定",
};

export class GestureController {
  constructor({ video, canvas, stateEl, fpsEl, readoutEl }) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.stateEl = stateEl;
    this.fpsEl = fpsEl;
    this.readoutEl = readoutEl;
    this.runtimeEl = document.querySelector("#gesture-runtime");
    this.latencyEl = document.querySelector("#gesture-latency");
    this.handsEl = document.querySelector("#gesture-hands");
    this.landmarksEl = document.querySelector("#gesture-landmarks");

    this.stream = null;
    this.handLandmarker = null;
    this.running = false;
    this.detecting = false;
    this.detectTimer = 0;
    this.renderFrameId = 0;

    this.command = { ...EMPTY_INPUT };
    this.runtimeLabel = "YOLO-Hand 重建中";
    this.statusLevel = "idle";
    this.statusText = "等待摄像头";
    this.activeGesture = "standby";
    this.candidateGesture = "standby";
    this.candidateFrames = 0;

    this.lastHand = null;
    this.lastRawHand = null;
    this.lastDetectedAt = 0;
    this.palmTrail = [];
    this.latencyMs = 0;
    this.inferenceFps = 0;
    this.statsFrames = 0;
    this.statsStartedAt = performance.now();
    this.lastMetricPaint = 0;
    this.lastStatePaint = 0;
    this.detectedHands = 0;
    this.landmarkCount = 0;

    this.viewWidth = 1;
    this.viewHeight = 1;
    this.cover = {
      offsetX: 0,
      offsetY: 0,
      drawWidth: 1,
      drawHeight: 1,
      scale: 1,
      sourceWidth: 1,
      sourceHeight: 1,
    };

    this.paintMetrics(true);
    this.paintState("等待摄像头", "idle", true);
    this.drawEmptyPreview("等待摄像头");
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error("摄像头不可用");
      error.stage = "camera";
      throw error;
    }

    this.paintState("请求摄像头", "loading", true);
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 320, max: 480 },
        height: { ideal: 240, max: 360 },
        frameRate: { ideal: 24, max: 30 },
        facingMode: "user",
      },
    });

    this.video.srcObject = this.stream;
    this.video.muted = true;
    this.video.playsInline = true;
    await this.video.play();
    this.resizeCanvas();
    this.drawPreviewFrame();

    try {
      this.runtimeLabel = "YOLO-Hand 加载模型";
      this.paintState("加载手骨模型", "loading", true);
      await this.assertLocalResource(`${WASM_ROOT}/vision_wasm_nosimd_internal.wasm`);
      await this.assertLocalResource(HAND_MODEL);

      const vision = await import("@mediapipe/tasks-vision");
      const fileset = await vision.FilesetResolver.forVisionTasks(WASM_ROOT);
      this.handLandmarker = await this.createLandmarker(vision, fileset, "CPU")
        .catch(async (cpuError) => {
          console.warn("CPU 手骨初始化失败，尝试 GPU。", cpuError);
          this.runtimeLabel = "YOLO-Hand GPU";
          this.paintState("CPU失败，尝试GPU", "loading", true);
          return this.createLandmarker(vision, fileset, "GPU");
        });
    } catch (error) {
      const detail = this.getErrorText(error);
      const runtimeError = new Error(detail);
      runtimeError.stage = "runtime";
      runtimeError.cause = error;
      this.runtimeLabel = "YOLO-Hand 模型失败";
      this.command = this.makeCommand("手骨模型失败", 0, 0.65, 0, false);
      this.paintState(`手骨模型失败: ${detail}`, "error", true);
      this.publishDebug("runtime", null);
      throw runtimeError;
    }

    this.running = true;
    this.activeGesture = "standby";
    this.candidateGesture = "standby";
    this.candidateFrames = 0;
    this.lastHand = null;
    this.lastRawHand = null;
    this.palmTrail = [];
    this.runtimeLabel ||= "YOLO-Hand CPU";
    this.paintState(`${this.runtimeLabel} | 运行中`, "ready", true);
    this.startRenderLoop();
    this.scheduleDetection(0);
  }

  async createLandmarker(vision, fileset, delegate) {
    const landmarker = await vision.HandLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: HAND_MODEL,
        delegate,
      },
      runningMode: "VIDEO",
      numHands: 1,
      minHandDetectionConfidence: 0.58,
      minHandPresenceConfidence: 0.56,
      minTrackingConfidence: 0.52,
    });
    this.runtimeLabel = `YOLO-Hand ${delegate}`;
    return landmarker;
  }

  async assertLocalResource(url) {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`${url} ${response.status}`);
  }

  stop() {
    this.running = false;
    if (this.detectTimer) window.clearTimeout(this.detectTimer);
    if (this.renderFrameId) window.cancelAnimationFrame(this.renderFrameId);
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.video.pause();
    this.video.srcObject = null;
    this.handLandmarker?.close?.();
    this.handLandmarker = null;
    this.lastHand = null;
    this.lastRawHand = null;
    this.palmTrail = [];
    this.command = this.makeCommand("摄像头已停止", 0, 0.45, 0, false);
    this.paintMetrics(true);
    this.drawEmptyPreview("摄像头已停止");
  }

  getCommand() {
    return { ...this.command };
  }

  startRenderLoop() {
    const render = () => {
      if (!this.running) return;
      this.drawPreviewFrame();
      this.renderFrameId = window.requestAnimationFrame(render);
    };
    render();
  }

  scheduleDetection(delayMs = 1000 / TARGET_DETECT_FPS) {
    if (!this.running) return;
    this.detectTimer = window.setTimeout(() => this.detectOnce(), delayMs);
  }

  detectOnce() {
    if (!this.running || this.detecting || !this.handLandmarker) {
      this.scheduleDetection();
      return;
    }

    if (
      this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      !this.video.videoWidth ||
      !this.video.videoHeight
    ) {
      this.scheduleDetection(80);
      return;
    }

    this.detecting = true;
    const started = performance.now();
    try {
      this.resizeCanvas();
      const results = this.handLandmarker.detectForVideo(this.video, started);
      this.latencyMs = performance.now() - started;
      this.handleDetection(results);
    } catch (error) {
      const detail = this.getErrorText(error);
      console.error("Hand detection failed:", error);
      this.command = this.makeCommand("手骨推理异常", 0, 0.65, 0, false);
      this.paintState(`手骨推理异常: ${detail}`, "error", true);
      this.publishDebug("detect", null);
    } finally {
      this.detecting = false;
      const nextDelay = this.latencyMs > 42 ? 1000 / 16 : 1000 / TARGET_DETECT_FPS;
      this.scheduleDetection(nextDelay);
    }
  }

  handleDetection(results) {
    const hands = results.landmarks ?? [];
    this.detectedHands = hands.length;
    this.landmarkCount = hands.reduce((sum, hand) => sum + hand.length, 0);
    this.updateFps();

    if (!hands.length) {
      this.registerNoHand();
      return;
    }

    const rawHand = hands[0];
    const hand = this.smoothHand(rawHand);
    this.lastRawHand = rawHand;
    this.lastHand = hand;
    this.lastDetectedAt = performance.now();

    const classified = this.classifyHand(hand);
    this.updateStableGesture(classified.type);
    this.command = this.commandForGesture(this.activeGesture, classified.confidence);

    const stateText = `${GESTURE_LABELS[this.activeGesture]} | 候选 ${GESTURE_LABELS[classified.type]} ${this.candidateFrames}/${this.framesNeeded(classified.type)} | ${classified.fingers}指`;
    this.paintState(stateText, this.activeGesture === "unknown" ? "idle" : "ready");
    if (this.readoutEl) this.readoutEl.textContent = this.command.label;
    this.paintMetrics();
    this.publishDebug("running", classified);
  }

  registerNoHand() {
    this.lastRawHand = null;
    if (performance.now() - this.lastDetectedAt > 180) this.lastHand = null;
    this.palmTrail = [];
    this.activeGesture = "noHand";
    this.candidateGesture = "noHand";
    this.candidateFrames = 0;
    this.command = this.makeCommand("未识别手骨", 0, 0.45, 0, false);
    this.paintState("未识别手骨 | 请把完整手掌放进识别窗", "idle");
    if (this.readoutEl) this.readoutEl.textContent = "未识别手骨";
    this.paintMetrics();
    this.publishDebug("no-hand", null);
  }

  classifyHand(hand) {
    const fingers = this.countExtendedFingers(hand);
    const palm = this.getPalmCenter(hand);
    const previewPalm = this.toPreviewPoint(palm);
    const displayPalm = {
      x: previewPalm.x / this.viewWidth,
      y: previewPalm.y / this.viewHeight,
    };
    const now = performance.now();
    this.palmTrail.push({ ...displayPalm, time: now });
    while (
      this.palmTrail.length > 0 &&
      now - this.palmTrail[0].time > PALM_TRAIL_MS
    ) {
      this.palmTrail.shift();
    }

    const curlScore = this.countCurledFingers(hand);
    if (fingers <= 1 && curlScore >= 3) {
      return { type: "fist", fingers, confidence: 0.94 };
    }

    if (fingers >= 4) {
      const oldest = this.palmTrail[0] ?? { ...displayPalm, time: now };
      const elapsed = now - oldest.time;
      const dx = displayPalm.x - oldest.x;
      if (elapsed > 120 && dx > 0.105) {
        return { type: "right", fingers, confidence: 0.88 };
      }
      if (elapsed > 120 && dx < -0.105) {
        return { type: "left", fingers, confidence: 0.88 };
      }
      return { type: "open", fingers, confidence: 0.92 };
    }

    return { type: "unknown", fingers, confidence: 0.42 };
  }

  countExtendedFingers(hand) {
    const palm = this.getPalmCenter(hand);
    const wrist = hand[0];
    const palmScale = Math.max(this.distance(wrist, hand[9]), 0.05);
    let count = 0;

    const thumbTip = hand[4];
    const thumbMcp = hand[2];
    if (
      Math.abs(thumbTip.x - thumbMcp.x) > palmScale * 0.72 ||
      this.distance(thumbTip, palm) > this.distance(hand[3], palm) * 1.14
    ) {
      count += 1;
    }

    for (const [tipId, pipId, mcpId] of [
      [8, 6, 5],
      [12, 10, 9],
      [16, 14, 13],
      [20, 18, 17],
    ]) {
      const tip = hand[tipId];
      const pip = hand[pipId];
      const mcp = hand[mcpId];
      const verticalOpen = tip.y < pip.y - palmScale * 0.18;
      const radialOpen =
        this.distance(tip, wrist) > this.distance(pip, wrist) * 1.03 &&
        this.distance(tip, palm) > this.distance(mcp, palm) * 1.06;
      if (verticalOpen || radialOpen) count += 1;
    }

    return count;
  }

  countCurledFingers(hand) {
    const palm = this.getPalmCenter(hand);
    let curled = 0;
    for (const [tipId, pipId] of [
      [8, 6],
      [12, 10],
      [16, 14],
      [20, 18],
    ]) {
      if (this.distance(hand[tipId], palm) < this.distance(hand[pipId], palm) * 1.22) {
        curled += 1;
      }
    }
    if (this.distance(hand[4], palm) < this.distance(hand[2], palm) * 1.18) {
      curled += 1;
    }
    return curled;
  }

  updateStableGesture(type) {
    if (type === this.candidateGesture) {
      this.candidateFrames += 1;
    } else {
      this.candidateGesture = type;
      this.candidateFrames = 1;
    }

    if (this.candidateFrames >= this.framesNeeded(type)) {
      this.activeGesture = type;
    }
  }

  framesNeeded(type) {
    if (type === "right" || type === "left" || type === "fist") return 2;
    if (type === "open") return 2;
    return 3;
  }

  commandForGesture(type, confidence = 0) {
    if (type === "open") {
      return this.makeCommand("张掌前进", 1, 0, 0, true, confidence, true);
    }
    if (type === "fist") {
      return this.makeCommand("握拳停车", 0, 1, 0, true, confidence, true);
    }
    if (type === "right") {
      return this.makeCommand("右滑右转", 0.55, 0, 1, true, confidence, true);
    }
    if (type === "left") {
      return this.makeCommand("左滑左转", 0.55, 0, -1, true, confidence, true);
    }
    if (type === "unknown") {
      return this.makeCommand("骨架不稳定", 0, 0.25, 0, false, confidence, true);
    }
    return this.makeCommand("未识别手骨", 0, 0.45, 0, false, 0, false);
  }

  smoothHand(hand) {
    if (!this.lastHand || this.lastHand.length !== hand.length) {
      return hand.map((point) => ({ ...point }));
    }

    const alpha = 0.48;
    return hand.map((point, index) => {
      const previous = this.lastHand[index];
      return {
        x: previous.x * (1 - alpha) + point.x * alpha,
        y: previous.y * (1 - alpha) + point.y * alpha,
        z: (previous.z || 0) * (1 - alpha) + (point.z || 0) * alpha,
      };
    });
  }

  drawPreviewFrame() {
    if (!this.ctx) return;
    this.resizeCanvas();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.viewWidth, this.viewHeight);

    if (
      this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      this.video.videoWidth &&
      this.video.videoHeight
    ) {
      this.drawMirroredVideo(ctx);
    } else {
      this.drawEmptyPreview("等待摄像头");
    }

    if (this.lastHand && performance.now() - this.lastDetectedAt < 260) {
      this.drawHand(ctx, this.lastHand, this.activeGesture);
    }
  }

  drawMirroredVideo(ctx) {
    const { offsetX, offsetY, drawWidth, drawHeight } = this.cover;
    ctx.save();
    ctx.translate(this.viewWidth, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(this.video, offsetX, offsetY, drawWidth, drawHeight);
    ctx.restore();
  }

  drawEmptyPreview(label) {
    if (!this.ctx) return;
    this.resizeCanvas();
    this.ctx.fillStyle = "#05070b";
    this.ctx.fillRect(0, 0, this.viewWidth, this.viewHeight);
    this.ctx.fillStyle = "rgba(244, 247, 251, 0.72)";
    this.ctx.font =
      '700 14px Inter, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    this.ctx.fillText(label, 14, 28);
  }

  drawHand(ctx, hand, gesture) {
    const color = this.colorForGesture(gesture);
    this.drawPalmTrail(ctx);
    this.drawHandBox(ctx, hand, color);
    this.drawConnections(ctx, hand);
    this.drawLandmarks(ctx, hand, color);
  }

  drawHandBox(ctx, hand, color) {
    const points = hand.map((point) => this.toPreviewPoint(point));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const point of points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }

    const padding = 14;
    const x = Math.max(3, minX - padding);
    const y = Math.max(3, minY - padding);
    const width = Math.min(this.viewWidth - x - 3, maxX - minX + padding * 2);
    const height = Math.min(this.viewHeight - y - 3, maxY - minY + padding * 2);
    const label = `${GESTURE_LABELS[this.activeGesture]} ${Math.round(this.latencyMs)}ms`;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.shadowColor = "rgba(53, 243, 255, 0.55)";
    ctx.shadowBlur = 9;
    ctx.strokeRect(x, y, width, height);
    ctx.shadowBlur = 0;

    ctx.font =
      '700 12px Inter, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
    const labelWidth = Math.min(Math.max(82, ctx.measureText(label).width + 12), width);
    ctx.fillStyle = "rgba(4, 9, 14, 0.84)";
    ctx.fillRect(x, Math.max(3, y - 22), labelWidth, 20);
    ctx.fillStyle = "#eaffff";
    ctx.fillText(label, x + 6, Math.max(17, y - 7), labelWidth - 12);
    ctx.restore();
  }

  drawConnections(ctx, hand) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 54, 44, 0.94)";
    ctx.lineWidth = 2.8;
    ctx.shadowColor = "rgba(255, 38, 32, 0.55)";
    ctx.shadowBlur = 7;
    ctx.beginPath();
    for (const [from, to] of HAND_CONNECTIONS) {
      const a = this.toPreviewPoint(hand[from]);
      const b = this.toPreviewPoint(hand[to]);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  drawLandmarks(ctx, hand, color) {
    ctx.save();
    ctx.lineWidth = 1.9;
    ctx.strokeStyle = "rgba(222, 255, 180, 0.92)";
    ctx.fillStyle = color;
    ctx.shadowColor = "rgba(96, 255, 134, 0.48)";
    ctx.shadowBlur = 7;

    for (const point of hand) {
      const p = this.toPreviewPoint(point);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4.8, 0, FULL_CIRCLE);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  drawPalmTrail(ctx) {
    if (this.palmTrail.length < 2) return;

    ctx.save();
    ctx.strokeStyle = "rgba(70, 223, 255, 0.95)";
    ctx.lineWidth = 2.2;
    ctx.shadowColor = "rgba(70, 223, 255, 0.55)";
    ctx.shadowBlur = 8;
    ctx.beginPath();
    for (let index = 0; index < this.palmTrail.length; index += 1) {
      const point = this.palmTrail[index];
      const x = point.x * this.viewWidth;
      const y = point.y * this.viewHeight;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  toPreviewPoint(point) {
    const xInDrawnVideo =
      this.cover.offsetX + point.x * this.cover.sourceWidth * this.cover.scale;
    const y = this.cover.offsetY + point.y * this.cover.sourceHeight * this.cover.scale;
    return {
      x: this.viewWidth - xInDrawnVideo,
      y,
    };
  }

  resizeCanvas() {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width || 370);
    const height = Math.max(1, rect.height || 278);
    const ratio = Math.min(window.devicePixelRatio || 1, 1.7);
    const canvasWidth = Math.round(width * ratio);
    const canvasHeight = Math.round(height * ratio);
    if (this.canvas.width !== canvasWidth || this.canvas.height !== canvasHeight) {
      this.canvas.width = canvasWidth;
      this.canvas.height = canvasHeight;
    }

    this.viewWidth = width;
    this.viewHeight = height;
    this.ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);

    const sourceWidth = this.video.videoWidth || 320;
    const sourceHeight = this.video.videoHeight || 240;
    const scale = Math.max(width / sourceWidth, height / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    this.cover = {
      sourceWidth,
      sourceHeight,
      scale,
      drawWidth,
      drawHeight,
      offsetX: (width - drawWidth) / 2,
      offsetY: (height - drawHeight) / 2,
    };
  }

  updateFps() {
    this.statsFrames += 1;
    const now = performance.now();
    const elapsed = now - this.statsStartedAt;
    if (elapsed >= 600) {
      this.inferenceFps = (this.statsFrames * 1000) / elapsed;
      this.statsFrames = 0;
      this.statsStartedAt = now;
    }
  }

  paintMetrics(force = false) {
    const now = performance.now();
    if (!force && now - this.lastMetricPaint < 180) return;
    this.lastMetricPaint = now;

    if (this.fpsEl) {
      this.fpsEl.textContent = this.running
        ? `${this.inferenceFps.toFixed(1)} FPS`
        : "-- FPS";
    }
    if (this.runtimeEl) this.runtimeEl.textContent = this.runtimeLabel;
    if (this.latencyEl) {
      this.latencyEl.textContent = this.running
        ? `${Math.round(this.latencyMs)} ms`
        : "-- ms";
    }
    if (this.handsEl) this.handsEl.textContent = `${this.detectedHands}`;
    if (this.landmarksEl) this.landmarksEl.textContent = `${this.landmarkCount}`;
  }

  paintState(text, level, force = false) {
    const now = performance.now();
    if (!force && text === this.statusText && level === this.statusLevel) return;
    if (!force && now - this.lastStatePaint < 130) return;

    this.statusText = text;
    this.statusLevel = level;
    this.lastStatePaint = now;
    if (this.stateEl) {
      this.stateEl.textContent = text;
      this.stateEl.dataset.level = level;
    }
    this.paintMetrics(force);
  }

  setState(text, level) {
    this.paintState(text, level, true);
    if (!this.running) {
      this.drawEmptyPreview(text.split("|")[0].slice(0, 18));
    }
  }

  getPalmCenter(hand) {
    const ids = [0, 5, 9, 13, 17];
    let x = 0;
    let y = 0;
    for (const id of ids) {
      x += hand[id].x;
      y += hand[id].y;
    }
    return { x: x / ids.length, y: y / ids.length };
  }

  distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0));
  }

  colorForGesture(type) {
    if (type === "fist") return "#ff3b30";
    if (type === "right" || type === "left") return "#35f3ff";
    if (type === "unknown") return "#ffe082";
    return "#78ff4a";
  }

  publishDebug(stage, classified) {
    window.__gestureDebug = {
      stage,
      runtime: this.runtimeLabel,
      activeGesture: this.activeGesture,
      candidateGesture: this.candidateGesture,
      candidateFrames: this.candidateFrames,
      classified,
      hands: this.detectedHands,
      landmarks: this.landmarkCount,
      latencyMs: this.latencyMs,
      fps: this.inferenceFps,
      command: this.command,
      canvas: {
        width: this.canvas.width,
        height: this.canvas.height,
        viewWidth: this.viewWidth,
        viewHeight: this.viewHeight,
      },
      cover: this.cover,
    };
  }

  getErrorText(error) {
    return error?.message || error?.name || String(error).slice(0, 90);
  }

  makeCommand(
    label,
    throttle,
    brake,
    steer,
    controlActive,
    confidence = 0,
    handVisible = false,
  ) {
    return {
      throttle,
      brake,
      steer,
      label,
      confidence,
      handVisible,
      controlActive,
    };
  }
}
