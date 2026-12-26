/**
 * Subtle haptic & Web Audio feedback for eyes-free high-speed bill scanning.
 */
let audioCtx = null;

function getAudioContext() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try {
    audioCtx = new Ctx();
    return audioCtx;
  } catch {
    return null;
  }
}

function playTone(freq, durationMs, delayMs = 0, gainPeak = 0.06, type = 'sine') {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const start = ctx.currentTime + delayMs / 1000;
    const end = start + durationMs / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(gainPeak, start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(end + 0.02);
  } catch {
    // Audio silently skipped on restricted devices
  }
}

function vibrate(pattern) {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') {
    return;
  }
  // Avoid Chrome console intervention error if triggered before a trusted user gesture
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) {
    return;
  }
  try {
    navigator.vibrate(pattern);
  } catch {
    // Vibration blocked or unsupported
  }
}

/**
 * Call lazily inside a user gesture to unlock Web Audio on iOS Safari.
 */
export function unlockFeedback() {
  getAudioContext();
}

/**
 * Subtle 40ms haptic tap + soft shutter tick on bill capture.
 */
export function triggerCaptureFeedback() {
  vibrate(40);
  playTone(980, 38, 0, 0.045, 'triangle');
}

/**
 * Distinct soft chime on Green OK result.
 */
export function triggerOkFeedback() {
  playTone(880, 65, 0, 0.04, 'sine');
  playTone(1174, 85, 70, 0.04, 'sine');
}

/**
 * Distinct double-pulse haptic & alert tone on Amber/Red warnings.
 */
export function triggerWarningFeedback(severity = 'amber') {
  if (severity === 'red') {
    vibrate([85, 60, 120]);
    playTone(340, 110, 0, 0.075, 'sawtooth');
    playTone(250, 160, 130, 0.075, 'sawtooth');
  } else {
    vibrate([45, 70, 45]);
    playTone(520, 80, 0, 0.06, 'triangle');
    playTone(440, 100, 105, 0.06, 'triangle');
  }
}
