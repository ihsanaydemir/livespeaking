// Tek yönlü bir Gemini Live çeviri oturumu (ham WebSocket).
//
// Çeviri modeli oturum başına tek hedef dil alır ve konuşma zaten o dildeyse sessiz kalır.
// İki yönlü sohbet için uygulama iki oturum açar: biri yabancı dile, biri Türkçeye çevirir.
//
// Modelin gerçek API'de gözlenen davranışı (tools/smoke-test.mjs ile doğrulandı):
//   • Oturum açık kaldıkça durmadan ses yollar; çevirecek söz yokken bu ses sessizliktir.
//   • "Tur bitti" işareti göndermez; yazılar ve ses kesintisiz akar.
//   • Giriş ve çıkış yazılarında dil kodu (languageCode) bildirir.

const decoder = new TextDecoder();
const CHUNK_MS = 100;
const MAX_QUEUED_CHUNKS = 80; // bağlanırken en fazla 8 sn ses bekletilir
const SETUP_TIMEOUT_MS = 12000;

const audioMessage = (b64) => `{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"${b64}"}}}`;

// 100 ms sessizlik (16 kHz, 16 bit).
const SILENCE_B64 = btoa(String.fromCharCode(...new Uint8Array(3200)));

function decodePcm16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, bytes.length >> 1);
}

function sampleRateOf(mimeType) {
  const m = /rate=(\d+)/.exec(mimeType || '');
  return m ? Number(m[1]) : 24000;
}

export class LiveSession {
  /**
   * @param {{endpoint:string, apiKey:string, model:string, target:string, instruction?:string, voiceName?:string}} options
   * @param {object} handlers onReady, onInput(text, lang), onOutput(text, lang), onAudio(pcm, rate),
   *                          onTurnComplete, onInterrupted, onClose({code, reason, byUs, wasReady, timedOut})
   */
  constructor(options, handlers) {
    this.options = options;
    this.handlers = handlers;
    this.state = 'idle'; // idle → connecting → ready → closed
    this.queue = [];
    this.readyAt = 0;
    this.byUs = false;
    this.timedOut = false;
  }

  get isOpen() {
    return this.state === 'connecting' || this.state === 'ready';
  }

  connect() {
    const { endpoint, apiKey } = this.options;
    this.state = 'connecting';
    const ws = new WebSocket(`${endpoint}?key=${encodeURIComponent(apiKey)}`);
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ setup: this.setupMessage() }));
    ws.onmessage = (event) => this.receive(event.data);
    ws.onclose = (event) => this.closed(event);
    this.setupTimer = setTimeout(() => {
      if (this.state === 'connecting') {
        this.timedOut = true;
        ws.close();
      }
    }, SETUP_TIMEOUT_MS);
  }

  setupMessage() {
    const { model, target, instruction, voiceName } = this.options;
    const generationConfig = {
      responseModalities: ['AUDIO'],
      translationConfig: { targetLanguageCode: target, echoTargetLanguage: false },
    };
    if (voiceName) {
      generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName } } };
    }
    const setup = {
      model: `models/${model.replace(/^models\//, '')}`,
      generationConfig,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    };
    if (instruction) setup.systemInstruction = { parts: [{ text: instruction }] };
    return setup;
  }

  /** 100 ms'lik 16 kHz PCM parçası (base64). Bağlantı kurulana kadar bekletilir. */
  sendAudio(b64) {
    if (this.state === 'ready') {
      this.ws.send(audioMessage(b64));
    } else if (this.state === 'connecting') {
      this.queue.push(b64);
      if (this.queue.length > MAX_QUEUED_CHUNKS) this.queue.shift();
    }
  }

  /**
   * 100 ms sessizlik yollar. Model sesi gerçek zamanlı işlediği için, konuşma bittikten
   * sonra birkaç saniye sessizlik akıtılmazsa cümlenin sonu çevrilmeden kalır.
   */
  sendSilence() {
    if (this.state === 'ready') this.ws.send(audioMessage(SILENCE_B64));
  }

  close() {
    this.byUs = true;
    clearTimeout(this.setupTimer);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
  }

  receive(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : decoder.decode(data));
    } catch {
      return;
    }

    if (msg.setupComplete) {
      clearTimeout(this.setupTimer);
      this.state = 'ready';
      this.readyAt = performance.now();
      for (const b64 of this.queue) this.ws.send(audioMessage(b64));
      this.queue = [];
      this.handlers.onReady?.();
      return;
    }

    const content = msg.serverContent;
    if (!content) return;

    if (content.interrupted) this.handlers.onInterrupted?.();

    const heard = content.inputTranscription;
    if (heard?.text) this.handlers.onInput?.(heard.text, heard.languageCode);

    const said = content.outputTranscription;
    if (said?.text) this.handlers.onOutput?.(said.text, said.languageCode);

    for (const part of content.modelTurn?.parts || []) {
      const inline = part.inlineData;
      if (inline?.data && (!inline.mimeType || inline.mimeType.startsWith('audio/'))) {
        this.handlers.onAudio?.(decodePcm16(inline.data), sampleRateOf(inline.mimeType));
      }
    }

    if (content.turnComplete || content.generationComplete) this.handlers.onTurnComplete?.();
  }

  closed(event) {
    clearTimeout(this.setupTimer);
    const wasReady = this.state === 'ready';
    this.state = 'closed';
    this.queue = [];
    this.handlers.onClose?.({
      code: event.code,
      reason: event.reason || '',
      byUs: this.byUs,
      wasReady,
      timedOut: this.timedOut,
      livedMs: wasReady ? performance.now() - this.readyAt : 0,
    });
  }
}

export { CHUNK_MS };
