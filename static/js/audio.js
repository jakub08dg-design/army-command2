/* Subtle Web Audio API tactical sound synthesizer (muted by default) */
window.TacticalAudio = (function () {
  let enabled = false;
  let ctx = null;

  function ensureCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) ctx = new AC();
    }
    if (ctx && ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone(freq, duration, type = "sine", gainVal = 0.04, delay = 0) {
    if (!enabled) return;
    const c = ensureCtx();
    if (!c) return;
    const t = c.currentTime + delay;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gainVal, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(g);
    g.connect(c.destination);
    osc.start(t);
    osc.stop(t + duration + 0.02);
  }

  return {
    isEnabled() {
      return enabled;
    },
    toggle() {
      enabled = !enabled;
      if (enabled) {
        ensureCtx();
        tone(880, 0.06, "triangle", 0.035);
      }
      return enabled;
    },
    click() {
      tone(1040, 0.04, "triangle", 0.025);
    },
    launch() {
      tone(320, 0.14, "sawtooth", 0.045, 0);
      tone(480, 0.14, "sawtooth", 0.045, 0.15);
      tone(640, 0.25, "triangle", 0.05, 0.30);
    },
    impact() {
      tone(140, 0.35, "sawtooth", 0.06, 0);
      tone(85, 0.55, "sine", 0.07, 0.06);
    },
    alert() {
      tone(880, 0.12, "square", 0.03, 0);
      tone(660, 0.12, "square", 0.03, 0.15);
    },
    interceptSuccess() {
      tone(520, 0.09, "triangle", 0.04, 0);
      tone(780, 0.09, "triangle", 0.045, 0.10);
      tone(1040, 0.22, "sine", 0.05, 0.20);
    },
    interceptFail() {
      tone(280, 0.14, "sawtooth", 0.04, 0);
      tone(190, 0.22, "sawtooth", 0.045, 0.15);
    },
  };
})();
