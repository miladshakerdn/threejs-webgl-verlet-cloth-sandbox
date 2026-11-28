import * as THREE from "three";

// Three mono 24 kHz takes per recording, loaded from assets/audio/*.wav
export const clothSound = (() => {
  const recordingUrls = {
    nylon: "assets/audio/nylon.wav",
    heavy: "assets/audio/heavy.wav",
    cotton: "assets/audio/cotton.wav",
    snap: "assets/audio/snap.wav",
    rip: "assets/audio/rip.wav",
  };

  const buffers = {};
  const lastTake = {};
  const interactionGain = 1.08;
  let fabricRef = { skirt: 0, denier: 40 };
  let ctx,
    output,
    lastTime = 0,
    nextStroke = 0,
    travel = 0,
    nearLimit = false,
    strokeGain;
  let loadingPromise = null;

  function setFabric(fabric) {
    fabricRef = fabric;
  }

  function stopStroke() {
    if (strokeGain && ctx) {
      strokeGain.gain.cancelScheduledValues(ctx.currentTime);
      strokeGain.gain.setTargetAtTime(0, ctx.currentTime, 0.018);
      strokeGain = null;
    }
  }

  const previous = new THREE.Vector3();
  const enabled = document.querySelector("#soundOn");
  const haptics = document.querySelector("#touchPulse");

  for (const control of [enabled, haptics]) {
    if (!control) continue;
    const key = "filament." + control.id;
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) control.checked = saved === "true";
    } catch {}
    control.addEventListener("change", () => {
      try {
        localStorage.setItem(key, String(control.checked));
      } catch {}
    });
  }

  document.addEventListener("pointerup", () => {
    if (enabled?.checked && ctx?.state === "suspended") {
      ctx.resume().catch(() => {});
    }
  });

  function loadAllBuffers() {
    if (loadingPromise || !ctx) return loadingPromise;
    loadingPromise = Promise.all(
      Object.entries(recordingUrls).map(async ([key, url]) => {
        try {
          const response = await fetch(url);
          const arrayBuffer = await response.arrayBuffer();
          buffers[key] = await ctx.decodeAudioData(arrayBuffer);
        } catch (err) {
          console.warn(
            `Failed to load audio buffer "${key}" from ${url}:`,
            err,
          );
        }
      }),
    );
    return loadingPromise;
  }

  function begin() {
    stopStroke();
    previous.set(0, 0, 0);
    travel = 0;
    nearLimit = false;
    lastTime = performance.now();
    nextStroke = 0;

    if (!enabled?.checked) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!ctx) {
      try {
        ctx = new AudioCtx();
      } catch {
        return;
      }
      output = ctx.createGain();
      output.gain.value = interactionGain;
      output.connect(ctx.destination);
      loadAllBuffers();
    }

    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
  }

  function play(key, level, rate, cutoff, stroke = false) {
    if (!enabled?.checked || ctx?.state !== "running" || document.hidden)
      return 0;
    const buffer = buffers[key];
    if (!buffer) return 0;

    const span = buffer.duration / 3;
    const take =
      lastTake[key] === undefined
        ? Math.floor(Math.random() * 3)
        : (lastTake[key] + 1 + Math.floor(Math.random() * 2)) % 3;
    lastTake[key] = take;

    const source = ctx.createBufferSource();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    source.buffer = buffer;
    source.playbackRate.value = rate;
    filter.type = "lowpass";
    filter.Q.value = 0.65;
    filter.frequency.value = cutoff;
    gain.gain.value = level;

    source.connect(filter);
    filter.connect(gain);
    gain.connect(output);

    if (stroke) {
      stopStroke();
      strokeGain = gain;
    }

    source.onended = () => {
      if (strokeGain === gain) strokeGain = null;
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
    };

    source.start(ctx.currentTime, take * span, span);
    return span / rate;
  }

  function pulse(ms) {
    if (haptics?.checked && navigator.vibrate) navigator.vibrate(ms);
  }

  function drag(target, load, skirt = false) {
    const now = performance.now();
    const distance = target.distanceTo(previous);
    travel += distance;
    previous.copy(target);

    if (!skirt && load > 0.8 && !nearLimit) {
      pulse(9);
      nearLimit = true;
    }
    if (load < 0.67) nearLimit = false;
    if (now - lastTime < 15 || travel < 0.0025) return;

    const speed = Math.min(1, (travel * 330) / Math.max(15, now - lastTime));
    lastTime = now;
    travel = 0;

    const heavy = skirt && fabricRef.skirt !== 3;
    const key = skirt ? (heavy ? "heavy" : "cotton") : "nylon";
    const body = skirt ? 1 : 0.6 + fabricRef.denier / 120;
    const volume =
      (skirt ? 0.29 : 0.17) *
      body *
      Math.sqrt(speed) *
      (0.74 + 0.26 * Math.min(1, load));

    if (now >= nextStroke || !strokeGain) {
      const duration = play(
        key,
        volume,
        0.87 + 0.22 * speed,
        skirt ? (heavy ? 4800 : 6600) : 4500 + 1600 * speed,
        true,
      );
      nextStroke = now + duration * 890;
    }

    if (strokeGain && ctx) {
      const t = ctx.currentTime;
      const g = strokeGain.gain;
      g.cancelScheduledValues(t);
      g.setTargetAtTime(volume, t, 0.012);
      g.setTargetAtTime(0, t + 0.065, 0.027);
    }
  }

  function tear() {
    pulse(16);
    stopStroke();
    play("rip", 0.25, 1.12, 6500);
  }

  function contact(lift, speed) {
    stopStroke();
    const strength = Math.min(1, 0.72 * lift + 0.28 * Math.min(1, speed));
    if (strength > 0.035) {
      play(
        "snap",
        0.23 * strength,
        0.9 + strength * 0.1,
        1450 + strength * 1350,
      );
    }
  }

  if (enabled) {
    enabled.addEventListener("change", () => {
      if (enabled.checked) begin();
      if (output && ctx) {
        output.gain.setTargetAtTime(
          enabled.checked ? interactionGain : 0,
          ctx.currentTime,
          0.008,
        );
      }
    });
  }

  return { begin, drag, tear, contact, stopStroke, setFabric };
})();
