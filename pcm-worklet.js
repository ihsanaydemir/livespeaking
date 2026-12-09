// Mikrofon sesini ses iş parçacığında 16 kHz / 16 bit / tek kanal PCM'e çevirir
// ve 100 ms'lik parçalar hâlinde ana iş parçacığına yollar.

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    // sampleRate: AudioWorklet'in sağladığı, bağlamın gerçek örnekleme hızı (44.1k / 48k).
    this.ratio = sampleRate / (o.targetRate || 16000);
    this.size = o.chunkSamples || 1600;
    this.chunk = new Int16Array(this.size);
    this.count = 0;
    this.sum = 0; // o anki çıkış örneğine düşen girişlerin ağırlıklı toplamı
    this.filled = 0; // o çıkış örneği için biriken giriş süresi
    this.energy = 0;
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;

    // Kutu filtresiyle alt örnekleme: her çıkış örneği, karşılık geldiği giriş aralığının ortalamasıdır.
    for (let i = 0; i < input.length; i++) {
      const sample = input[i];
      let remaining = 1;
      while (remaining > 0) {
        const take = Math.min(this.ratio - this.filled, remaining);
        this.sum += sample * take;
        this.filled += take;
        remaining -= take;
        if (this.filled >= this.ratio - 1e-6) {
          let v = this.sum / this.ratio;
          this.sum = 0;
          this.filled = 0;
          if (v > 1) v = 1;
          else if (v < -1) v = -1;
          this.energy += v * v;
          this.chunk[this.count++] = v < 0 ? v * 0x8000 : v * 0x7fff;
          if (this.count === this.size) this.flush();
        }
      }
    }
    return true;
  }

  flush() {
    const rms = Math.sqrt(this.energy / this.size);
    const buffer = this.chunk.buffer;
    this.port.postMessage({ pcm: buffer, rms }, [buffer]);
    this.chunk = new Int16Array(this.size);
    this.count = 0;
    this.energy = 0;
  }
}

registerProcessor('pcm-capture', PcmCapture);
