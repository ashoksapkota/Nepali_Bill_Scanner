/**
 * Rear-camera controller using getUserMedia with environment facingMode,
 * continuous autofocus when supported, optional torch control, and
 * visibilitychange lifecycle management for iOS Safari & Android Chrome.
 */
export class CameraController {
  constructor(videoEl, { onStateChange, onTorchSupport } = {}) {
    this.videoEl = videoEl;
    this.onStateChange = onStateChange || (() => {});
    this.onTorchSupport = onTorchSupport || (() => {});
    this.stream = null;
    this.track = null;
    this.torchSupported = false;
    this.torchOn = false;
    this.isStarting = false;
    this.stoppedManually = false;

    this._handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        this._stopStreamOnly();
      } else if (!this.stoppedManually) {
        this.start();
      }
    };
  }

  attachLifecycle() {
    document.addEventListener('visibilitychange', this._handleVisibility);
  }

  detachLifecycle() {
    document.removeEventListener('visibilitychange', this._handleVisibility);
  }

  isActive() {
    return Boolean(
      this.stream &&
        this.track &&
        this.track.readyState === 'live' &&
        this.videoEl &&
        this.videoEl.readyState >= 2
    );
  }

  async start() {
    if (this.isStarting) return;
    if (this.stream && this.track && this.track.readyState === 'live') {
      return;
    }
    this.stoppedManually = false;
    this.isStarting = true;
    this.onStateChange({ state: 'starting', message: 'Starting rear camera…' });

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.isStarting = false;
      this.onStateChange({
        state: 'unavailable',
        message:
          window.isSecureContext === false
            ? 'Camera requires HTTPS (or localhost). Open this app over HTTPS on your phone.'
            : 'Camera API is not supported in this browser.',
      });
      return;
    }

    try {
      const constraints = {
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.stream = stream;
      const [track] = stream.getVideoTracks();
      this.track = track || null;

      if (this.videoEl) {
        this.videoEl.srcObject = stream;
        this.videoEl.setAttribute('playsinline', 'true');
        this.videoEl.muted = true;
        await this.videoEl.play().catch(() => {});
      }

      await this._configureCapabilities();
      this.onStateChange({ state: 'live', message: '' });
    } catch (err) {
      this._stopStreamOnly();
      const name = err && err.name ? err.name : '';
      let message = 'Unable to access rear camera.';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        message = 'Camera permission denied. Allow camera access in browser settings and tap Retry.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        message = 'No camera device detected on this browser.';
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        message = 'Camera is currently in use by another app. Close it and tap Retry.';
      }
      this.onStateChange({ state: 'error', message });
    } finally {
      this.isStarting = false;
    }
  }

  async _configureCapabilities() {
    this.torchSupported = false;
    this.torchOn = false;

    if (!this.track || typeof this.track.getCapabilities !== 'function') {
      this.onTorchSupport(false);
      return;
    }

    try {
      const caps = this.track.getCapabilities() || {};
      const advanced = {};

      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        advanced.focusMode = 'continuous';
      }

      if (Object.keys(advanced).length > 0 && typeof this.track.applyConstraints === 'function') {
        await this.track.applyConstraints({ advanced: [advanced] }).catch(() => {});
      }

      this.torchSupported = Boolean(caps.torch);
      this.onTorchSupport(this.torchSupported);
    } catch {
      this.onTorchSupport(false);
    }
  }

  async toggleTorch() {
    if (!this.track || !this.torchSupported || typeof this.track.applyConstraints !== 'function') {
      return false;
    }
    const next = !this.torchOn;
    try {
      await this.track.applyConstraints({ advanced: [{ torch: next }] });
      this.torchOn = next;
      return this.torchOn;
    } catch {
      return this.torchOn;
    }
  }

  _stopStreamOnly() {
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    this.stream = null;
    this.track = null;
    this.torchOn = false;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  stop() {
    this.stoppedManually = true;
    this._stopStreamOnly();
    this.detachLifecycle();
  }
}
