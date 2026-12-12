export type FaceTrackState = 'INIT' | 'SEARCHING' | 'LOCKED' | 'ERROR';

interface FaceLandmark {
  x: number;
  y: number;
  z: number;
}

interface FaceMeshResults {
  multiFaceLandmarks?: FaceLandmark[][];
}

interface MediaPipeFaceMesh {
  setOptions(options: Record<string, unknown>): void;
  onResults(cb: (results: FaceMeshResults) => void): void;
  send(input: { image: HTMLVideoElement | HTMLCanvasElement }): Promise<void>;
  close?(): Promise<void>;
}

declare global {
  interface Window {
    FaceMesh?: new (config: { locateFile: (file: string) => string }) => MediaPipeFaceMesh;
  }
}

export interface WebcamFaceTrackerOptions {
  /** 追蹤到人眼偏移時回呼：nx, ny ∈ [-1, 1]，estZ 為雙眼外角跨距反推之觀看距離（公尺） */
  onEyeNormalized: (nx: number, ny: number, estZ: number) => void;
  /** 超過逾時未偵測到人臉時回呼（可平滑回正中心） */
  onFaceLost?: () => void;
  /** 狀態變更回呼 */
  onStateChange?: (state: FaceTrackState, detail?: string) => void;
  /** 靈敏度倍率 */
  gainX?: number;
  gainY?: number;
  /** 基準距離（公尺），對應標準坐姿下的雙眼外角跨距 */
  refZ?: number;
}

/**
 * 鏡頭相機人臉追蹤器（離線 MediaPipe FaceMesh，雙眼中點 Landmark 133 / 362）。
 * 以 320×240 低延遲擷取，並提供可選的除錯鏡像預覽畫布。
 */
export class WebcamFaceTracker {
  public state: FaceTrackState = 'INIT';
  public stateDetail = '等待鏡頭授權';
  public trackFps = 0;

  private readonly opts: WebcamFaceTrackerOptions;
  private readonly baseGainX: number;
  private readonly baseGainY: number;
  private readonly refZ: number;
  /** 在 refZ (0.68m) 距離時，雙眼外角 (33↔263) 以畫面高度歸一化的參考跨距（依實測 0.59m → 0.68m 校準） */
  private readonly refEyeSpan = 0.167;
  /** 動態測距 Z 的變化靈敏度（0.25 = 極克制沉穩的景深呼吸感，避免前後微動過度變焦） */
  private readonly zGain = 0.25;
  private sensitivity = 1.0;

  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private faceMesh: MediaPipeFaceMesh | null = null;
  private previewCanvas: HTMLCanvasElement | null = null;
  private previewCtx: CanvasRenderingContext2D | null = null;

  private running = false;
  private busy = false;
  private rafId = 0;
  private lastSeenMs = 0;
  private lostNotified = false;
  private fpsFrames = 0;
  private fpsLastMs = 0;
  private lastEyePt: { cx: number; cy: number } | null = null;

  // 輕微死區與雜訊過濾
  private filteredNx = 0;
  private filteredNy = 0;
  private filteredZ = 0.68;
  private hasFilterInit = false;

  constructor(options: WebcamFaceTrackerOptions) {
    this.opts = options;
    // 左右維持 2.64 滿行程，上下調低為 1.55 避免坐姿微抬頭/點頭造成垂直晃動
    this.baseGainX = options.gainX ?? 2.64;
    this.baseGainY = options.gainY ?? 1.55;
    this.refZ = options.refZ ?? 0.68;
    this.filteredZ = this.refZ;
  }

  /** 即時調整鏡頭追蹤靈敏度倍率（預設 1.0） */
  public setSensitivity(scale: number): void {
    this.sensitivity = Math.max(0.2, Math.min(2.5, scale));
  }

  public getSensitivity(): number {
    return this.sensitivity;
  }

  public setPreviewCanvas(canvas: HTMLCanvasElement | null): void {
    this.previewCanvas = canvas;
    this.previewCtx = canvas ? canvas.getContext('2d') : null;
  }

  private setState(state: FaceTrackState, detail = ''): void {
    if (this.state === state && this.stateDetail === detail) return;
    this.state = state;
    this.stateDetail = detail;
    this.opts.onStateChange?.(state, detail);
  }

  public async start(): Promise<void> {
    if (this.running) return;
    if (!window.FaceMesh) {
      this.setState('ERROR', '缺少離線 face_mesh.js');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.setState('ERROR', '瀏覽器不支援攝影機（需 localhost 或 HTTPS）');
      return;
    }

    this.setState('INIT', '啟動鏡頭中...');
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 320 },
          height: { ideal: 240 },
          frameRate: { ideal: 30 },
          facingMode: 'user',
        },
        audio: false,
      });

      const video = document.createElement('video');
      video.srcObject = this.stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      this.video = video;

      const fm = new window.FaceMesh({
        locateFile: (file: string) => `./lib/mediapipe_assets/${file}`,
      });
      fm.setOptions({
        maxNumFaces: 1,
        refineLandmarks: false,
        minDetectionConfidence: 0.4,
        minTrackingConfidence: 0.3,
      });
      fm.onResults((res) => this.handleResults(res));
      this.faceMesh = fm;

      this.running = true;
      this.fpsLastMs = performance.now();
      this.setState('SEARCHING', '搜尋人臉中');
      this.loop();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState('ERROR', `鏡頭無法開啟：${msg}`);
    }
  }

  private loop(): void {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(() => this.loop());

    if (this.busy || !this.video || !this.faceMesh) return;
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return;

    this.busy = true;
    this.faceMesh
      .send({ image: this.video })
      .catch(() => {
        // 忽略單幀推論異常
      })
      .finally(() => {
        this.busy = false;
      });
  }

  private handleResults(results: FaceMeshResults): void {
    const now = performance.now();
    this.fpsFrames += 1;
    if (now - this.fpsLastMs >= 600) {
      this.trackFps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLastMs));
      this.fpsFrames = 0;
      this.fpsLastMs = now;
    }

    const faces = results.multiFaceLandmarks;
    if (faces && faces.length > 0 && faces[0].length > 362) {
      const lm = faces[0];
      // Landmark 133（右眼內角）與 362（左眼內角）中點即為鼻樑眉心雙眼中點
      const cx = (lm[133].x + lm[362].x) * 0.5;
      const cy = (lm[133].y + lm[362].y) * 0.5;
      this.lastEyePt = { cx, cy };
      this.lastSeenMs = now;
      this.lostNotified = false;

      // 鏡像對映：人往實體螢幕右方移 → 鏡頭畫面偏左 (cx < 0.5) → nx > 0
      const rawNx = Math.max(-1, Math.min(1, (0.5 - cx) * 2.0 * this.baseGainX * this.sensitivity));
      const rawNy = Math.max(-1, Math.min(1, (0.5 - cy) * 2.0 * this.baseGainY * this.sensitivity));

      // 雙眼外角 Landmark 33 ↔ 263 跨距反推真實距離 Z（修正畫面寬高比，歪頭不影響測距）
      const vw = this.video?.videoWidth || 320;
      const vh = this.video?.videoHeight || 240;
      const aspect = vw / Math.max(vh, 1);
      const spanX = (lm[263].x - lm[33].x) * aspect;
      const spanY = lm[263].y - lm[33].y;
      const eyeSpan = Math.max(Math.hypot(spanX, spanY), 0.03);
      const physZ = this.refZ * (this.refEyeSpan / eyeSpan);
      const rawZ = Math.max(0.55, Math.min(1.4, this.refZ + (physZ - this.refZ) * this.zGain));

      if (!this.hasFilterInit) {
        this.filteredNx = rawNx;
        this.filteredNy = rawNy;
        this.filteredZ = rawZ;
        this.hasFilterInit = true;
      } else {
        // 小死區抗手震抖動
        const dx = rawNx - this.filteredNx;
        const dy = rawNy - this.filteredNy;
        if (Math.hypot(dx, dy) > 0.012) {
          this.filteredNx += dx * 0.42;
          this.filteredNy += dy * 0.42;
        }
        // Z 距離採獨立強濾波與死區，避免微晃造成畫面呼吸感
        const dz = rawZ - this.filteredZ;
        if (Math.abs(dz) > 0.018) {
          this.filteredZ += dz * 0.15;
        }
      }

      this.setState('LOCKED', `${this.trackFps} Hz`);
      this.opts.onEyeNormalized(this.filteredNx, this.filteredNy, this.filteredZ);
    } else {
      this.lastEyePt = null;
      if (this.lastSeenMs > 0 && now - this.lastSeenMs > 2200) {
        this.setState('SEARCHING', '未偵測到人臉');
        if (!this.lostNotified) {
          this.lostNotified = true;
          this.hasFilterInit = false;
          this.opts.onFaceLost?.();
        }
      }
    }

    this.drawPreview();
  }

  private drawPreview(): void {
    if (!this.previewCanvas || !this.previewCtx || !this.video) return;
    const ctx = this.previewCtx;
    const cw = this.previewCanvas.width;
    const ch = this.previewCanvas.height;

    ctx.save();
    // 鏡像繪製方便使用者直覺對準
    ctx.translate(cw, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(this.video, 0, 0, cw, ch);
    ctx.restore();

    if (this.lastEyePt) {
      const px = (1 - this.lastEyePt.cx) * cw;
      const py = this.lastEyePt.cy * ch;
      ctx.strokeStyle = '#5bff9c';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#5bff9c';
      ctx.beginPath();
      ctx.arc(px, py, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  public dispose(): void {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    void this.faceMesh?.close?.();
    this.faceMesh = null;
  }
}
