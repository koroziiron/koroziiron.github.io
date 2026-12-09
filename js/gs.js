// Цвет цифры ГС: <1730 серый · 1730–1749 белый · 1750–1769 золотой · 1770–1779 фиолетовый
// ≥1780 фиолетовый переливающийся, поверх мелкие пульсирующие «молнии»-трещинки
export function gsClass(gs) {
  const n = parseFloat(gs) || 0;
  if (n < 1730) return 'gs-grey';
  if (n < 1750) return 'gs-white';
  if (n < 1770) return 'gs-gold';
  if (n < 1780) return 'gs-violet';
  return 'gs-storm';
}

const SVGNS = 'http://www.w3.org/2000/svg';

// Детерминированный «рандом» от имени: у одного персонажа трещинки всегда одинаковые
function rng(seed) {
  let h = 2166136261;
  for (const c of String(seed)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 10000) / 10000; };
}

function cracks(seed) {
  const r = rng(seed);
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'nick-cracks');
  svg.setAttribute('viewBox', '0 0 100 20');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const count = 6 + Math.floor(r() * 4);                 // 6–9 штук
  for (let i = 0; i < count; i++) {
    let x = 4 + r() * 92, y = r() < .5 ? 0 : 20 * r();   // начало — сверху или где-то внутри
    let d = `M${x.toFixed(1)} ${y.toFixed(1)}`;
    const steps = 3 + Math.floor(r() * 3);
    for (let k = 0; k < steps; k++) {                    // зигзаг вниз
      x += (r() - .5) * 11; y += 3 + r() * 4;
      d += ` L${Math.max(0, Math.min(100, x)).toFixed(1)} ${Math.min(20, y).toFixed(1)}`;
    }
    const p = document.createElementNS(SVGNS, 'path');
    p.setAttribute('d', d);
    p.style.animationDelay = (-r() * 3).toFixed(2) + 's';
    p.style.animationDuration = (1.6 + r() * 1.8).toFixed(2) + 's';
    svg.appendChild(p);
  }
  return svg;
}

// Для 1780+ добавляет трещинки внутрь уже созданного элемента с цифрой
export function decorateGs(el, gs, seed) {
  if (gsClass(gs) === 'gs-storm' && !el.querySelector('.gs-cracks')) {
    const c = cracks(seed || gs); c.setAttribute('class', 'gs-cracks'); el.appendChild(c);
  }
  return el;
}

// Ник персонажа с ГС 1780+ получает разноцветное пульсирующее свечение
export function glowNick(el, gs) {
  if ((parseFloat(gs) || 0) >= 1780) el.classList.add('nick-glow');
  return el;
}
