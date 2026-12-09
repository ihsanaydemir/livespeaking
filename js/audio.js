// Mikrofon yakalama ve çeviri sesini oynatma (Web Audio).

import { DEV } from './dev.js';

// Çeviri sesi bittikten sonra hoparlör yankısının sönmesi için beklenen süre.
const ECHO_TAIL_MS = 500;
// Modelin yolladığı sesin bu düzeyin altındaki parçaları sessizlik sayılır (0..1 RMS).
const SPEECH_RMS = 0.008;
// Cümle içinde korunacak en uzun duraklama.
const MAX_PAUSE_S = 0.6;

/** Bir oturumdan gelen 24 kHz PCM akışındaki konuşmayı aralıksız sıraya dizip çalar. */
class PcmPlayer {
  constructor(context) {
    this.context = context;
    this.sources = new Set();
    this.nextTime = 0;
    this.playing = false;
    this.endedAt = -Infinity;
    this.pause = 0; // art arda çalınan sessizlik süresi
    this.lead = null; // en son atılan sessiz parça
    this.onchange = () => {};
  }

  /**
   * Model oturum boyunca kesintisiz ses yollar; söz yokken bu ses sessizliktir.
   * Yalnızca konuşmayı (ve cümle içindeki kısa duraklamaları) çalar, gerisini atar.
   * @returns {boolean} parça konuşma içeriyorsa true
   */
  enqueue(pcm, rate) {
    const ctx = this.context;
    let energy = 0;
    for (let i = 0; i < pcm.length; i++) energy += pcm[i] * pcm[i];
    const isSpeech = Math.sqrt(energy / Math.max(1, pcm.length)) / 32768 > SPEECH_RMS;
    const duration = pcm.length / rate;
    const midUtterance = this.nextTime > ctx.currentTime - 0.05;

    if (!isSpeech) {
      if (midUtterance && this.pause < MAX_PAUSE_S) {
        this.pause += duration; // cümle içi duraklama: doğal ritmi koru
      } else {
        this.lead = pcm; // sözün yumuşak başlangıcı olabilir; bir sonraki parçayla birlikte çal
        return false;
      }
    } else {
      this.pause = 0;
      if (!midUtterance && this.lead) this.schedule(this.lead, rate);
    }
    this.lead = null;
    this.schedule(pcm, rate);
    return isSpeech;
  }

  schedule(pcm, rate) {
    const ctx = this.context;
    const buffer = ctx.createBuffer(1, pcm.length, rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    // Yeni bir konuşma başlıyorsa ağ dalgalanmasına karşı küçük bir tampon bırak.
    if (this.nextTime < ctx.currentTime + 0.02) this.nextTime = ctx.currentTime + 0.08;
    source.start(this.nextTime);
    this.nextTime += buffer.duration;

    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) this.finish();
    };
    if (!this.playing) {
      this.playing = true;
      this.onchange(true);
    }
  }

  stop() {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // henüz başlamamış kaynak
      }
    }
    this.sources.clear();
    this.nextTime = 0;
    this.lead = null;
    if (this.playing) this.finish();
  }

  finish() {
    this.playing = false;
    this.endedAt = performance.now();
    this.onchange(false);
  }

  /** Çalıyor ya da yankısı henüz sönmedi. */
  get audible() {
    const latencyMs = (this.context.outputLatency || 0) * 1000;
    return this.playing || performance.now() - this.endedAt < ECHO_TAIL_MS + latencyMs;
  }
}

export class AudioEngine {
  constructor() {
    this.context = null;
    this.players = {};
    this.micOn = false;
    this.workletLoaded = false;
    /** (base64 PCM, rms 0..1) → her 100 ms'de bir */
    this.onchunk = () => {};
    this.onmiclost = () => {};
  }

  /** Dokunma olayının içinde, beklemeden çağrılmalı (iOS ses kilidi). */
  unlock() {
    if (!this.context) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.context = new Ctx({ latencyHint: 'interactive' });
      // iOS: mikrofon açıkken sesin ahizeye değil hoparlöre gitmesi için.
      if (navigator.audioSession) {
        try {
          navigator.audioSession.type = 'play-and-record';
        } catch {
          // desteklenmiyor
        }
      }
    }
    if (this.context.state !== 'running') this.context.resume().catch(() => {});
    return this.context;
  }

  player(name) {
    if (!this.players[name]) this.players[name] = new PcmPlayer(this.unlock());
    return this.players[name];
  }

  /** Art arda çağrılsa da mikrofonu yalnızca bir kez açar. */
  startMic() {
    if (this.micOn) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.openMic().finally(() => (this.starting = null));
    }
    return this.starting;
  }

  async openMic() {
    const ctx = this.unlock();

    if (!this.workletLoaded) {
      await ctx.audioWorklet.addModule('pcm-worklet.js');
      this.workletLoaded = true;
    }

    let input;
    if (DEV.fakeMic) {
      input = this.fakeMic(ctx);
    } else {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw Object.assign(new Error('insecure'), { name: 'InsecureContext' });
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      const [track] = this.stream.getAudioTracks();
      track.addEventListener('ended', () => {
        if (this.micOn) this.onmiclost();
      });
      input = ctx.createMediaStreamSource(this.stream);
    }

    const capture = new AudioWorkletNode(ctx, 'pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { targetRate: 16000, chunkSamples: 1600 },
    });
    capture.port.onmessage = ({ data }) => {
      if (this.micOn) this.onchunk(toBase64(data.pcm), data.rms);
    };

    // Düğümün işlenmesi için çıkışa bağlı olması gerekir; ses vermemesi için kazanç sıfır.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    input.connect(capture).connect(mute).connect(ctx.destination);

    this.nodes = { input, capture, mute };
    this.micOn = true;
  }

  stopMic() {
    if (!this.micOn) return;
    this.micOn = false;
    const { input, capture, mute } = this.nodes;
    capture.port.onmessage = null;
    input.disconnect();
    capture.disconnect();
    mute.disconnect();
    this.nodes = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }

  stopPlayback() {
    for (const player of Object.values(this.players)) player.stop();
  }

  // Test için sahte mikrofon.
  //   say(): sahte sunucunun tanıdığı tonlar — 300 Hz "Türkçe konuşan", 900 Hz "karşı taraf".
  //   play(url): bir ses dosyasını mikrofona konuşulmuş gibi verir (gerçek API'yi denemek için).
  fakeMic(ctx) {
    if (!this.fake) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const mix = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain).connect(mix);
      osc.start();
      this.fake = { mix };
      window.__fakeMic = {
        say: (who = 'tr', ms = 1500) => {
          osc.frequency.value = who === 'tr' ? 300 : 900;
          gain.gain.value = 0.4;
          setTimeout(() => (gain.gain.value = 0), ms);
        },
        play: async (url) => {
          const buffer = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(mix);
          source.start();
          return buffer.duration;
        },
      };
    }
    return this.fake.mix;
  }
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x2000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000));
  }
  return btoa(bin);
}
