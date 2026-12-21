/* Complete US Army / Joint-style military rank catalog with inline SVG insignia */
window.RANKS = [
  // Enlisted
  { code: "PVT", name: "Private", pl: "Szeregowy", grade: "E-1", category: "Szeregowi", order: 1, stripes: 0, rockers: 0 },
  { code: "PV2", name: "Private Second Class", pl: "Szeregowy II klasy", grade: "E-2", category: "Szeregowi", order: 2, stripes: 1, rockers: 0 },
  { code: "PFC", name: "Private First Class", pl: "Starszy szeregowy", grade: "E-3", category: "Szeregowi", order: 3, stripes: 1, rockers: 1 },
  { code: "SPC", name: "Specialist", pl: "Specjalista", grade: "E-4", category: "Szeregowi", order: 4, special: "SPC" },
  { code: "CPL", name: "Corporal", pl: "Kapral", grade: "E-4", category: "Podoficerowie", order: 5, stripes: 2, rockers: 0 },
  { code: "SGT", name: "Sergeant", pl: "Sierżant", grade: "E-5", category: "Podoficerowie", order: 6, stripes: 3, rockers: 0 },
  { code: "SSG", name: "Staff Sergeant", pl: "Sierżant sztabowy", grade: "E-6", category: "Podoficerowie", order: 7, stripes: 3, rockers: 1 },
  { code: "SFC", name: "Sergeant First Class", pl: "Sierżant I klasy", grade: "E-7", category: "Podoficerowie", order: 8, stripes: 3, rockers: 2 },
  { code: "MSG", name: "Master Sergeant", pl: "Starszy sierżant", grade: "E-8", category: "Podoficerowie", order: 9, stripes: 3, rockers: 3 },
  { code: "1SG", name: "First Sergeant", pl: "Pierwszy sierżant", grade: "E-8", category: "Podoficerowie", order: 10, stripes: 3, rockers: 3, center: "diamond" },
  { code: "SGM", name: "Sergeant Major", pl: "Starszy sierżant sztabowy", grade: "E-9", category: "Podoficerowie", order: 11, stripes: 3, rockers: 3, center: "star" },
  { code: "CSM", name: "Command Sergeant Major", pl: "Chorąży dowodzenia", grade: "E-9", category: "Podoficerowie", order: 12, stripes: 3, rockers: 3, center: "wreath-star" },
  { code: "SMA", name: "Sergeant Major of the Army", pl: "Naczelny Sierżant Armii", grade: "E-9*", category: "Podoficerowie", order: 13, stripes: 3, rockers: 3, center: "triple-star" },

  // Warrant Officers
  { code: "WO1", name: "Warrant Officer 1", pl: "Chorąży 1. stopnia", grade: "W-1", category: "Chorążowie (WO)", order: 14, warrant: 1 },
  { code: "CW2", name: "Chief Warrant Officer 2", pl: "Starszy chorąży 2", grade: "W-2", category: "Chorążowie (WO)", order: 15, warrant: 2 },
  { code: "CW3", name: "Chief Warrant Officer 3", pl: "Starszy chorąży 3", grade: "W-3", category: "Chorążowie (WO)", order: 16, warrant: 3 },
  { code: "CW4", name: "Chief Warrant Officer 4", pl: "Starszy chorąży 4", grade: "W-4", category: "Chorążowie (WO)", order: 17, warrant: 4 },
  { code: "CW5", name: "Chief Warrant Officer 5", pl: "Starszy chorąży 5", grade: "W-5", category: "Chorążowie (WO)", order: 18, warrant: 5 },

  // Officers
  { code: "2LT", name: "Second Lieutenant", pl: "Podporucznik", grade: "O-1", category: "Oficerowie", order: 19, officer: "bar", color: "#d4af37" },
  { code: "1LT", name: "First Lieutenant", pl: "Porucznik", grade: "O-2", category: "Oficerowie", order: 20, officer: "bar", color: "#cbd5e1" },
  { code: "CPT", name: "Captain", pl: "Kapitan", grade: "O-3", category: "Oficerowie", order: 21, officer: "double-bar", color: "#cbd5e1" },
  { code: "MAJ", name: "Major", pl: "Major", grade: "O-4", category: "Oficerowie", order: 22, officer: "oak", color: "#d4af37" },
  { code: "LTC", name: "Lieutenant Colonel", pl: "Podpułkownik", grade: "O-5", category: "Oficerowie", order: 23, officer: "oak", color: "#cbd5e1" },
  { code: "COL", name: "Colonel", pl: "Pułkownik", grade: "O-6", category: "Oficerowie", order: 24, officer: "eagle", color: "#cbd5e1" },
  { code: "BG", name: "Brigadier General", pl: "Generał brygady", grade: "O-7", category: "Generałowie", order: 25, stars: 1 },
  { code: "MG", name: "Major General", pl: "Generał dywizji", grade: "O-8", category: "Generałowie", order: 26, stars: 2 },
  { code: "LTG", name: "Lieutenant General", pl: "Generał broni", grade: "O-9", category: "Generałowie", order: 27, stars: 3 },
  { code: "GEN", name: "General", pl: "Generał", grade: "O-10", category: "Generałowie", order: 28, stars: 4 },
  { code: "GA", name: "General of the Army", pl: "Generał Armii", grade: "O-11", category: "Generałowie", order: 29, stars: 5 },
];

window.RANK_MAP = Object.fromEntries(window.RANKS.map((r) => [r.code, r]));

window.getRank = function (code) {
  return window.RANK_MAP[code] || window.RANKS[0];
};

function _starPath(cx, cy, rOuter, rInner) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 === 0 ? rOuter : rInner;
    pts.push(`${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`);
  }
  return `M${pts.join("L")}Z`;
}

window.renderRankInsignia = function (code, size = 34) {
  const r = window.getRank(code);
  const bg = "#0f1720";
  const border = "#334155";
  const gold = "#d9b35f";
  const silver = "#cbd5e1";

  let inner = "";

  if (r.stars) {
    if (r.stars === 1) {
      inner = `<path d="${_starPath(24, 24, 10, 4.2)}" fill="${silver}"/>`;
    } else if (r.stars === 2) {
      inner = `<path d="${_starPath(15, 24, 7.5, 3.2)}" fill="${silver}"/><path d="${_starPath(33, 24, 7.5, 3.2)}" fill="${silver}"/>`;
    } else if (r.stars === 3) {
      inner = `<path d="${_starPath(12, 24, 6.4, 2.7)}" fill="${silver}"/><path d="${_starPath(24, 24, 6.4, 2.7)}" fill="${silver}"/><path d="${_starPath(36, 24, 6.4, 2.7)}" fill="${silver}"/>`;
    } else if (r.stars === 4) {
      inner = `<path d="${_starPath(15, 16, 5.8, 2.5)}" fill="${silver}"/><path d="${_starPath(33, 16, 5.8, 2.5)}" fill="${silver}"/><path d="${_starPath(15, 32, 5.8, 2.5)}" fill="${silver}"/><path d="${_starPath(33, 32, 5.8, 2.5)}" fill="${silver}"/>`;
    } else {
      for (let i = 0; i < 5; i++) {
        const ang = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
        inner += `<path d="${_starPath(24 + 11 * Math.cos(ang), 24 + 11 * Math.sin(ang), 5.2, 2.2)}" fill="${gold}"/>`;
      }
    }
  } else if (r.officer === "bar") {
    inner = `<rect x="19" y="10" width="10" height="28" rx="1.5" fill="${r.color}" stroke="#0b1017" stroke-width="1"/>`;
  } else if (r.officer === "double-bar") {
    inner = `<rect x="12" y="11" width="9" height="26" rx="1.2" fill="${r.color}"/><rect x="27" y="11" width="9" height="26" rx="1.2" fill="${r.color}"/><rect x="18" y="16" width="12" height="3" fill="${r.color}"/><rect x="18" y="29" width="12" height="3" fill="${r.color}"/>`;
  } else if (r.officer === "oak") {
    inner = `<path d="M24 9 L28 16 L36 14 L33 22 L39 27 L31 30 L28 36 L25 32 L25 39 L23 39 L23 32 L20 36 L17 30 L9 27 L15 22 L12 14 L20 16 Z" fill="${r.color}"/>`;
  } else if (r.officer === "eagle") {
    inner = `<path d="M8 18 L18 20 L24 12 L30 20 L40 18 L34 25 L36 33 L28 30 L24 37 L20 30 L12 33 L14 25 Z" fill="${r.color}"/><circle cx="24" cy="24" r="3" fill="${bg}"/>`;
  } else if (r.warrant) {
    if (r.warrant === 5) {
      inner = `<rect x="19" y="8" width="10" height="32" rx="1" fill="${silver}"/><line x1="24" y1="8" x2="24" y2="40" stroke="#111827" stroke-width="2.5"/>`;
    } else {
      inner = `<rect x="19" y="8" width="10" height="32" rx="1" fill="${silver}" stroke="#0b1017" stroke-width="1"/>`;
      const count = r.warrant;
      const startY = count === 1 ? 22 : count === 2 ? 17 : count === 3 ? 13 : 10;
      const step = count <= 2 ? 9 : count === 3 ? 8 : 7.5;
      for (let i = 0; i < count; i++) {
        inner += `<rect x="21" y="${startY + i * step}" width="6" height="4.5" fill="#111827"/>`;
      }
    }
  } else if (r.special === "SPC") {
    inner = `<path d="M24 9 L37 22 L37 37 L11 37 L11 22 Z" fill="${gold}" opacity="0.22" stroke="${gold}" stroke-width="2"/><path d="M24 16 L31 28 L24 25 L17 28 Z" fill="${gold}"/>`;
  } else if (r.stripes === 0) {
    inner = `<rect x="14" y="21" width="20" height="6" rx="2" fill="#475569"/><text x="24" y="26" text-anchor="middle" font-size="6" fill="#cbd5e1" font-family="monospace">E-1</text>`;
  } else {
    const sc = r.stripes || 0;
    const rc = r.rockers || 0;
    const baseY = 24 - ((sc - 1) * 3) + (rc > 0 ? -3 : 3);
    for (let i = 0; i < sc; i++) {
      const y = baseY - (sc - 1 - i) * 5.2;
      inner += `<path d="M10 ${y + 5} L24 ${y - 4} L38 ${y + 5}" fill="none" stroke="${gold}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    for (let i = 0; i < rc; i++) {
      const y = baseY + 8.5 + i * 4.5;
      inner += `<path d="M11 ${y} Q24 ${y + 6.5} 37 ${y}" fill="none" stroke="${gold}" stroke-width="2.7" stroke-linecap="round"/>`;
    }
    if (r.center === "diamond") {
      inner += `<polygon points="24,18 28,23 24,28 20,23" fill="${gold}"/>`;
    } else if (r.center === "star") {
      inner += `<path d="${_starPath(24, 23, 4.8, 2)}" fill="${gold}"/>`;
    } else if (r.center === "wreath-star") {
      inner += `<circle cx="24" cy="23" r="5.5" fill="none" stroke="${gold}" stroke-width="1.3"/><path d="${_starPath(24, 23, 4.0, 1.8)}" fill="${gold}"/>`;
    } else if (r.center === "triple-star") {
      inner += `<path d="${_starPath(24, 22, 4.2, 1.8)}" fill="${silver}"/><circle cx="19" cy="26" r="1.7" fill="${silver}"/><circle cx="29" cy="26" r="1.7" fill="${silver}"/>`;
    }
  }

  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" class="rank-svg" aria-label="${r.code}">
    <rect x="2" y="2" width="44" height="44" rx="7" fill="${bg}" stroke="${border}" stroke-width="1.8"/>
    <rect x="4.5" y="4.5" width="39" height="39" rx="5" fill="none" stroke="${r.stars || r.officer ? '#64748b' : '#3b4252'}" stroke-width="0.7" opacity="0.5"/>
    ${inner}
  </svg>`;
};

window.buildRankOptionsHtml = function (selectedCode) {
  const groups = {};
  for (const r of window.RANKS) {
    if (!groups[r.category]) groups[r.category] = [];
    groups[r.category].push(r);
  }
  return Object.entries(groups)
    .map(([cat, list]) => {
      const opts = list
        .map(
          (r) =>
            `<option value="${r.code}" ${r.code === selectedCode ? "selected" : ""}>[${r.grade}] ${r.code} — ${r.name} (${r.pl})</option>`
        )
        .join("");
      return `<optgroup label="${cat}">${opts}</optgroup>`;
    })
    .join("");
};
