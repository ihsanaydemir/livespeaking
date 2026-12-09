// Geliştirme kancaları. Normal kullanımda hiçbiri etkin değildir.
//   ?mock=1     → Google yerine tools/dev-server.mjs içindeki sahte uç noktaya bağlanır.
//   ?mock=bad   → sahte uç nokta "geçersiz anahtar" hatası döndürür (hata ekranını denemek için).
//   ?fakemic    → mikrofon yerine test tonu kullanır; window.__fakeMic.say('tr' | 'them', ms)

const params = new URLSearchParams(location.search);

export const DEV = {
  mock: params.get('mock'),
  fakeMic: params.has('fakemic'),
};

const GOOGLE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export function liveEndpoint() {
  if (!DEV.mock) return GOOGLE;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/mock-live`;
}

export function effectiveKey(apiKey) {
  if (!DEV.mock) return apiKey;
  return DEV.mock === '1' ? 'mock' : DEV.mock;
}
