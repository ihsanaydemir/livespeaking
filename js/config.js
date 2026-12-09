// Diller, ortamlar ve çeviri modeline verilen yönergeler.

export const ME = { code: 'tr', flag: '🇹🇷', name: 'Türkçe', native: 'Türkçe', hint: 'Dokun, konuş' };

// native / hint / waiting: karşı tarafın kendi dilinde göreceği yazılar.
export const LANGS = [
  { code: 'en', flag: '🇬🇧', name: 'İngilizce', native: 'English', english: 'English', hint: 'Tap to speak', waiting: 'The translation will appear here', polite: '' },
  { code: 'de', flag: '🇩🇪', name: 'Almanca', native: 'Deutsch', english: 'German', hint: 'Tippen & sprechen', waiting: 'Die Übersetzung erscheint hier', polite: 'Sie' },
  { code: 'fr', flag: '🇫🇷', name: 'Fransızca', native: 'Français', english: 'French', hint: 'Touchez pour parler', waiting: 'La traduction s’affichera ici', polite: 'vous' },
  { code: 'it', flag: '🇮🇹', name: 'İtalyanca', native: 'Italiano', english: 'Italian', hint: 'Tocca per parlare', waiting: 'La traduzione apparirà qui', polite: 'Lei' },
  { code: 'es', flag: '🇪🇸', name: 'İspanyolca', native: 'Español', english: 'Spanish', hint: 'Toca para hablar', waiting: 'La traducción aparecerá aquí', polite: 'usted' },
  { code: 'ar', flag: '🇸🇦', name: 'Arapça', native: 'العربية', english: 'Arabic', hint: 'اضغط للتحدث', waiting: 'ستظهر الترجمة هنا', polite: '' },
];

export const SCENES = [
  {
    id: 'general', icon: '🌍', name: 'Genel',
    context: 'General travel situations: asking for directions, information or help, and small everyday exchanges.',
  },
  {
    id: 'hotel', icon: '🏨', name: 'Otel',
    context: 'Hotel reception: check-in and check-out, reservation, passport, room type, breakfast, Wi-Fi, late check-out, city tax, deposit, luggage storage, housekeeping, problems with the room.',
  },
  {
    id: 'restaurant', icon: '🍽️', name: 'Restoran',
    context: 'Restaurant or café: table for a number of people, menu, ordering, allergens and dietary needs (halal, vegetarian, no pork, no alcohol), how the meat is cooked, spiciness, drinks, the bill, service charge and tip, paying by card or cash.',
  },
  {
    id: 'car', icon: '🚗', name: 'Araç kiralama', short: 'Kiralama',
    context: 'Car rental desk: reservation, driving licence and passport, credit card deposit or hold, insurance (full coverage, collision damage waiver, excess or deductible, theft protection), fuel policy (full to full), mileage limit, additional driver, automatic or manual gearbox, child seat, GPS, cross-border fee, tolls, damage report, return time and place.',
  },
  {
    id: 'transport', icon: '🚕', name: 'Ulaşım',
    context: 'Getting around: taxi, bus, tram, metro, train, ferry and airport. Tickets, single or return, day pass, platform, transfer, timetable, delay, fare, taximeter, addresses and directions, luggage, check-in, boarding gate.',
  },
  {
    id: 'shopping', icon: '🛍️', name: 'Alışveriş',
    context: 'Shops and stores: price, discount, size and fit, colour, trying on, fitting room, stock, tax-free or VAT refund, returns and exchanges, warranty, receipt, paying by card or cash, gift wrapping.',
  },
  {
    id: 'market', icon: '🛒', name: 'Market',
    context: 'Supermarket, grocery, bakery or street market: where a product is, weight and quantity (grams, kilos, pieces), freshness, ingredients, expiry date, price per kilo, bag, queue, checkout, bottle deposit.',
  },
  {
    id: 'chat', icon: '💬', name: 'Sohbet', casual: true,
    context: 'Friendly casual conversation: greetings, introductions, where someone is from, family, work, hobbies, food, football, compliments and jokes. Keep the warm, informal tone and the humour.',
  },
  {
    id: 'health', icon: '💊', name: 'Sağlık',
    context: 'Pharmacy, doctor or emergency: symptoms, pain, fever, allergies, medication and dosage, prescription, insurance, appointment, ambulance. Translate medical details with great care; never soften, shorten or leave anything out.',
  },
];

export const DEFAULT_MODEL = 'gemini-4-live-translate';
// Konuşanın sesi taklit edilmesin istenirse kullanılan hazır ses.
export const PRESET_VOICE = 'Kore';

// Google'ın yayımladığı ücretli katman fiyatları (Aralık 2026), dakika başına ABD doları.
export const RATES = { inputPerMin: 0.0053, outputPerMin: 0.0315 };

export const langByCode = (code) => LANGS.find((l) => l.code === code) || LANGS[0];
export const sceneById = (id) => SCENES.find((s) => s.id === id) || SCENES[0];

/**
 * dir = 'out': ben konuşuyorum (Türkçe → yabancı dil)
 * dir = 'in' : karşı taraf konuşuyor (yabancı dil → Türkçe)
 */
export function buildInstruction(dir, lang, scene) {
  const from = dir === 'out' ? 'Turkish' : lang.english;
  const to = dir === 'out' ? lang.english : 'Turkish';
  const lines = [
    `You are a professional interpreter in a live, face-to-face conversation between a Turkish traveller and a local ${lang.english} speaker.`,
    `Translate what is said in ${from} into natural spoken ${to}.`,
    'Translate only: never answer, comment, explain or add anything of your own. Keep the meaning, tone and politeness of the speaker, in short and clear everyday sentences.',
    'Say numbers, prices, currencies, dates, times, names, addresses, phone numbers, and room, flight and licence-plate numbers exactly as spoken.',
  ];
  if (!scene.casual) {
    const form = dir === 'out' ? lang.polite : 'siz';
    if (form) lines.push(`Address the listener with the polite form (${form}).`);
  }
  if (lang.code === 'ar') {
    lines.push(
      dir === 'out'
        ? 'Speak clear Modern Standard Arabic that speakers of any dialect understand.'
        : 'The speaker may use any Arabic dialect (Egyptian, Gulf, Levantine, Maghrebi).',
    );
  }
  lines.push(`Setting: ${scene.context}`);
  return lines.join('\n');
}
