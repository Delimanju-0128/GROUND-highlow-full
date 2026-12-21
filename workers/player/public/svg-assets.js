// Hand-crafted 3D-shaded SVG props matching the top-view tabletop reference (no neon glow!)

export const HERO_EMBLEM_SVG = `
<svg viewBox="0 0 180 110" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="hGold" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f7da8c"/>
      <stop offset="55%" stop-color="#c69336"/>
      <stop offset="100%" stop-color="#7c5516"/>
    </linearGradient>
    <filter id="hShadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="6" stdDeviation="4" flood-color="#000" flood-opacity="0.6"/>
    </filter>
  </defs>
  <g filter="url(#hShadow)">
    <rect x="34" y="16" width="54" height="76" rx="8" fill="#f7f2e5" stroke="#c89b42" stroke-width="2" transform="rotate(-12 61 54)"/>
    <text x="50" y="54" font-size="22" font-weight="900" fill="#1b1c20" transform="rotate(-12 61 54)">A</text>
    <text x="53" y="76" font-size="24" fill="#1b1c20" transform="rotate(-12 61 54)">♠</text>
    <rect x="92" y="16" width="54" height="76" rx="8" fill="#ffffff" stroke="#e4bc63" stroke-width="2.2" transform="rotate(10 119 54)"/>
    <text x="108" y="50" font-size="22" font-weight="900" fill="#c9342b" transform="rotate(10 119 54)">K</text>
    <text x="111" y="74" font-size="24" fill="#c9342b" transform="rotate(10 119 54)">♥</text>
    <circle cx="90" cy="84" r="16" fill="url(#hGold)" stroke="#5b3d0d" stroke-width="2"/>
    <circle cx="90" cy="84" r="11" fill="none" stroke="#fff0be" stroke-width="1.4" stroke-dasharray="3 2"/>
    <text x="90" y="89" text-anchor="middle" font-size="13" font-weight="900" fill="#2b1b05">G</text>
  </g>
</svg>
`;

export const ORNATE_CORNER_SVG = `
<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="cGold" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f7dc92"/>
      <stop offset="50%" stop-color="#c9973a"/>
      <stop offset="100%" stop-color="#765115"/>
    </linearGradient>
  </defs>
  <path d="M2,36 L2,8 Q2,2 8,2 L36,2 L36,10 Q18,10 14,14 Q10,18 10,36 Z" fill="url(#cGold)" stroke="#4c330c" stroke-width="1.5"/>
  <path d="M7,27 Q7,12 12,12 Q12,7 27,7" fill="none" stroke="#fff1c4" stroke-width="1.5" stroke-linecap="round"/>
  <circle cx="9" cy="9" r="2.6" fill="#fff2c8"/>
</svg>
`;

// Silver Metal Safe with black-and-gold spoked wheel handle & warm golden interior light
export const SILVER_SAFE_SVG = `
<svg viewBox="0 0 120 115" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="steelTop" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#dce3ea"/>
      <stop offset="100%" stop-color="#9aa5b0"/>
    </linearGradient>
    <linearGradient id="steelSide" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#9ca6b0"/>
      <stop offset="100%" stop-color="#58616b"/>
    </linearGradient>
    <linearGradient id="steelDoor" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#c3ccd5"/>
      <stop offset="55%" stop-color="#8b96a1"/>
      <stop offset="100%" stop-color="#555f69"/>
    </linearGradient>
    <radialGradient id="vaultGlow" cx="50%" cy="55%" r="60%">
      <stop offset="0%" stop-color="#fff8c9"/>
      <stop offset="45%" stop-color="#f5c953"/>
      <stop offset="100%" stop-color="#9a6412" stop-opacity="0.1"/>
    </radialGradient>
    <linearGradient id="goldCoin" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#f7da83"/>
      <stop offset="55%" stop-color="#c8922c"/>
      <stop offset="100%" stop-color="#8b5e13"/>
    </linearGradient>
  </defs>

  <!-- Ground shadow -->
  <ellipse cx="60" cy="105" rx="48" ry="8" fill="rgba(0,0,0,0.55)"/>

  <!-- Extra gold coin stacks beside safe -->
  <g>
    <rect x="6" y="79" width="14" height="22" rx="3" fill="url(#goldCoin)" stroke="#5c3d0a" stroke-width="1"/>
    <ellipse cx="13" cy="79" rx="7" ry="3" fill="#fae297" stroke="#855a14" stroke-width="0.9"/>
    <rect x="98" y="72" width="15" height="28" rx="3" fill="url(#goldCoin)" stroke="#5c3d0a" stroke-width="1"/>
    <ellipse cx="105.5" cy="72" rx="7.5" ry="3.2" fill="#fae297" stroke="#855a14" stroke-width="0.9"/>
  </g>

  <!-- Safe Body 3D Box -->
  <polygon points="22,22 52,8 102,18 76,34" fill="url(#steelTop)" stroke="#48505a" stroke-width="1.5"/>
  <polygon points="76,34 102,18 102,84 76,100" fill="url(#steelSide)" stroke="#3e454e" stroke-width="1.5"/>
  <rect x="20" y="22" width="58" height="78" rx="5" fill="#4e5760" stroke="#343b42" stroke-width="2"/>

  <!-- Golden Interior (revealed when door swings open) -->
  <rect x="27" y="30" width="44" height="62" rx="3" fill="#3b2608"/>
  <rect class="safe-gold-beam" x="27" y="30" width="44" height="62" rx="3" fill="url(#vaultGlow)"/>
  <!-- Stacked gold inside vault -->
  <g>
    <rect x="31" y="56" width="13" height="34" rx="2" fill="url(#goldCoin)" stroke="#7a5111" stroke-width="0.8"/>
    <ellipse cx="37.5" cy="56" rx="6.5" ry="2.6" fill="#ffeb9f"/>
    <rect x="44" y="48" width="13" height="42" rx="2" fill="url(#goldCoin)" stroke="#7a5111" stroke-width="0.8"/>
    <ellipse cx="50.5" cy="48" rx="6.5" ry="2.6" fill="#ffeb9f"/>
    <rect x="57" y="60" width="12" height="30" rx="2" fill="url(#goldCoin)" stroke="#7a5111" stroke-width="0.8"/>
    <ellipse cx="63" cy="60" rx="6" ry="2.4" fill="#ffeb9f"/>
  </g>

  <!-- Hinged Safe Door + Black-and-Gold Spoked Wheel Handle -->
  <g class="safe-door-group">
    <rect x="25" y="28" width="48" height="66" rx="4" fill="url(#steelDoor)" stroke="#3b434b" stroke-width="2"/>
    <!-- Rivets -->
    <circle cx="30" cy="33" r="1.8" fill="#eef3f7"/>
    <circle cx="68" cy="33" r="1.8" fill="#eef3f7"/>
    <circle cx="30" cy="89" r="1.8" fill="#eef3f7"/>
    <circle cx="68" cy="89" r="1.8" fill="#eef3f7"/>
    <!-- Hinges -->
    <rect x="22" y="38" width="5" height="12" rx="2" fill="#414952"/>
    <rect x="22" y="72" width="5" height="12" rx="2" fill="#414952"/>
    <!-- Spoked Wheel Handle -->
    <g class="safe-wheel-group">
      <circle cx="49" cy="61" r="15" fill="none" stroke="#1e2227" stroke-width="5"/>
      <circle cx="49" cy="61" r="15" fill="none" stroke="#c89b42" stroke-width="1.5"/>
      <line x1="49" y1="45" x2="49" y2="77" stroke="#22262b" stroke-width="3.6"/>
      <line x1="33" y1="61" x2="65" y2="61" stroke="#22262b" stroke-width="3.6"/>
      <line x1="38" y1="50" x2="60" y2="72" stroke="#22262b" stroke-width="3"/>
      <line x1="60" y1="50" x2="38" y2="72" stroke="#22262b" stroke-width="3"/>
      <circle cx="49" cy="61" r="5.2" fill="#e8be5e" stroke="#4f350c" stroke-width="1.5"/>
    </g>
  </g>
</svg>
`;

// Cozy STORE Cottage matching the bottom-left reference house
export const STORE_COTTAGE_SVG = `
<svg viewBox="0 0 140 116" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="roofGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#c97d3c"/>
      <stop offset="55%" stop-color="#9e5a24"/>
      <stop offset="100%" stop-color="#6b3915"/>
    </linearGradient>
    <linearGradient id="wallGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#d4bf9d"/>
      <stop offset="100%" stop-color="#9e8768"/>
    </linearGradient>
    <linearGradient id="winLight" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fff4b8"/>
      <stop offset="100%" stop-color="#f2a63b"/>
    </linearGradient>
  </defs>

  <ellipse cx="70" cy="108" rx="56" ry="7" fill="rgba(0,0,0,0.55)"/>

  <!-- Walls -->
  <rect x="26" y="48" width="88" height="54" rx="4" fill="url(#wallGrad)" stroke="#4c331c" stroke-width="2"/>
  <!-- Timber framing -->
  <line x1="52" y1="48" x2="52" y2="102" stroke="#5b3b1e" stroke-width="3"/>
  <line x1="112" y1="48" x2="112" y2="102" stroke="#5b3b1e" stroke-width="3"/>

  <!-- Glowing Amber Left Window -->
  <rect x="32" y="64" width="15" height="19" rx="2" fill="url(#winLight)" stroke="#543318" stroke-width="2"/>
  <line x1="39.5" y1="64" x2="39.5" y2="83" stroke="#543318" stroke-width="1.6"/>
  <line x1="32" y1="73.5" x2="47" y2="73.5" stroke="#543318" stroke-width="1.6"/>

  <!-- Door & Shop Window -->
  <rect x="60" y="72" width="18" height="30" rx="2" fill="#6b4222" stroke="#3f240f" stroke-width="2"/>
  <circle cx="74" cy="88" r="1.8" fill="#f3d280"/>
  <rect x="83" y="72" width="22" height="16" rx="2" fill="url(#winLight)" stroke="#4c3018" stroke-width="2"/>

  <!-- Striped Awning -->
  <g>
    <polygon points="52,58 116,58 122,71 50,71" fill="#f2e6cf" stroke="#5a391c" stroke-width="1.6"/>
    <polygon points="54,58 64,58 62,71 51,71" fill="#d4782f"/>
    <polygon points="74,58 84,58 84,71 74,71" fill="#d4782f"/>
    <polygon points="94,58 104,58 106,71 96,71" fill="#d4782f"/>
  </g>

  <!-- Roof -->
  <polygon points="14,54 70,12 126,54" fill="url(#roofGrad)" stroke="#4a270d" stroke-width="2.5" stroke-linejoin="round"/>
  <!-- Shingle lines -->
  <line x1="34" y1="40" x2="106" y2="40" stroke="#753d16" stroke-width="1.5"/>
  <line x1="48" y1="29" x2="92" y2="29" stroke="#753d16" stroke-width="1.5"/>
  <!-- Dormer Window -->
  <polygon points="60,26 70,16 80,26" fill="#8b4d1d" stroke="#4a270d" stroke-width="1.6"/>
  <rect x="64" y="24" width="12" height="10" fill="url(#winLight)" stroke="#4a270d" stroke-width="1.5"/>

  <!-- Wooden STORE Signboard -->
  <rect x="40" y="38" width="60" height="20" rx="4" fill="#6e431f" stroke="#e3bc68" stroke-width="2"/>
  <text x="70" y="53" text-anchor="middle" font-size="13" font-weight="900" fill="#fff1ca" letter-spacing="1.2">STORE</text>

  <!-- Little Barrel -->
  <ellipse cx="122" cy="95" rx="7" ry="10" fill="#7c4f26" stroke="#3e250f" stroke-width="1.5"/>
  <line x1="115" y1="92" x2="129" y2="92" stroke="#383c42" stroke-width="1.6"/>
  <line x1="115" y1="98" x2="129" y2="98" stroke="#383c42" stroke-width="1.6"/>
</svg>
`;

// Dynamic Stacked Gold Coins & Casino Chips for POT Zone
export function renderPotChipsSvg(pot, goldChipActive = false) {
  // Compute visual stack heights from pot (base 100 -> 1 stack, higher -> rich stacks!)
  const extra = Math.max(0, pot - 100);
  const goldCount = Math.min(10, 2 + Math.floor(extra / 70));
  const darkChipCount = Math.min(9, extra >= 50 ? 2 + Math.floor(extra / 110) : 1);
  const redChipCount = Math.min(7, extra >= 150 ? 1 + Math.floor(extra / 180) : 0);

  let chips = '';

  // Dark casino chip stack (right)
  for (let i = 0; i < darkChipCount; i++) {
    const y = 96 - i * 6.5;
    chips += `
      <ellipse cx="76" cy="${y + 3}" rx="15" ry="5.5" fill="#1b1e24" stroke="#0c0e11" stroke-width="1"/>
      <ellipse cx="76" cy="${y}" rx="15" ry="5.5" fill="#3a414c" stroke="#e5e8ec" stroke-width="1.2" stroke-dasharray="5 3"/>
      <ellipse cx="76" cy="${y}" rx="8.5" ry="3" fill="#232830" stroke="#9aa3ad" stroke-width="0.8"/>
    `;
  }

  // Gold coin stack (left-center)
  for (let i = 0; i < goldCount; i++) {
    const y = 98 - i * 5.8;
    chips += `
      <ellipse cx="44" cy="${y + 2.8}" rx="15.5" ry="5.5" fill="#9a6b1b" stroke="#57390a" stroke-width="1"/>
      <ellipse cx="44" cy="${y}" rx="15.5" ry="5.5" fill="#f1cd70" stroke="#a67521" stroke-width="1"/>
      <ellipse cx="44" cy="${y}" rx="10" ry="3.2" fill="none" stroke="#c8922d" stroke-width="0.8"/>
    `;
  }

  // Red chip stack (front center)
  for (let i = 0; i < redChipCount; i++) {
    const y = 104 - i * 6.2;
    chips += `
      <ellipse cx="60" cy="${y + 3}" rx="14" ry="5" fill="#7d1f19" stroke="#450f0c" stroke-width="1"/>
      <ellipse cx="60" cy="${y}" rx="14" ry="5" fill="#c7392f" stroke="#f7ece4" stroke-width="1.2" stroke-dasharray="4 3"/>
    `;
  }

  // Gold-plated "2" chip overlay when 금도금 칩 is active
  if (goldChipActive) {
    chips += `
      <g>
        <circle cx="58" cy="30" r="19" fill="#f6d57a" stroke="#7c5310" stroke-width="2.5"/>
        <circle cx="58" cy="30" r="14" fill="none" stroke="#fff4cc" stroke-width="1.6" stroke-dasharray="4 3"/>
        <text x="58" y="37" text-anchor="middle" font-size="20" font-weight="900" fill="#4f3105">2</text>
      </g>
    `;
  }

  return `
    <svg viewBox="0 0 116 116" xmlns="http://www.w3.org/2000/svg">
      <ellipse cx="58" cy="106" rx="46" ry="8" fill="rgba(0,0,0,0.45)"/>
      ${chips}
    </svg>
  `;
}

// Bespoke SVG Icons for all 8 Items + Joker Trap Card
export function getItemSvg(itemId, extra = {}) {
  switch (itemId) {
    case 'ice':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <polygon points="32,6 56,18 56,44 32,58 8,44 8,18" fill="#8fd4f5" stroke="#dff6ff" stroke-width="2.5"/>
          <polygon points="32,6 56,18 32,30 8,18" fill="#c7eeff"/>
          <polygon points="32,30 56,18 56,44 32,58" fill="#5aa8d6"/>
          <line x1="18" y1="22" x2="28" y2="38" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" opacity="0.8"/>
        </svg>`;
    case 'battery':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <rect x="24" y="6" width="16" height="6" rx="2" fill="#d0d6dc" stroke="#474e56" stroke-width="1.5"/>
          <rect x="16" y="12" width="32" height="46" rx="5" fill="#1e2228" stroke="#7d8690" stroke-width="2"/>
          <rect x="18" y="14" width="28" height="16" rx="3" fill="#cc3228"/>
          <path d="M35,24 L25,38 L32,38 L29,51 L41,35 L34,35 Z" fill="#f7d36a" stroke="#5f4109" stroke-width="1"/>
        </svg>`;
    case 'dynamite':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <rect x="16" y="20" width="11" height="36" rx="3" fill="#c93128" stroke="#5e1410" stroke-width="1.8"/>
          <rect x="27" y="18" width="11" height="38" rx="3" fill="#df3d33" stroke="#5e1410" stroke-width="1.8"/>
          <rect x="38" y="20" width="11" height="36" rx="3" fill="#b82b23" stroke="#5e1410" stroke-width="1.8"/>
          <rect x="15" y="30" width="35" height="6" fill="#23262b"/>
          <rect x="15" y="44" width="35" height="6" fill="#23262b"/>
          <path d="M32,18 Q34,8 45,10" fill="none" stroke="#d5c095" stroke-width="2.6" stroke-linecap="round"/>
          <polygon points="46,4 48,9 54,10 49,13 50,18 46,14 41,17 43,12 39,9 44,9" fill="#ffd95e" stroke="#d95a1e" stroke-width="1"/>
        </svg>`;
    case 'black_dice': {
      const roll = extra.roll || 6;
      const pipCoords = {
        1: [[32, 32]],
        2: [[22, 22], [42, 42]],
        3: [[22, 22], [32, 32], [42, 42]],
        4: [[22, 22], [42, 22], [22, 42], [42, 42]],
        5: [[22, 22], [42, 22], [32, 32], [22, 42], [42, 42]],
        6: [[22, 20], [42, 20], [22, 32], [42, 32], [22, 44], [42, 44]],
      }[roll] || [[22, 20], [42, 20], [22, 32], [42, 32], [22, 44], [42, 44]];
      const pips = pipCoords.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="4.2" fill="#f3cf72" stroke="#805813" stroke-width="1"/>`).join('');
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <rect x="10" y="10" width="44" height="44" rx="10" fill="#1d2025" stroke="#c89b42" stroke-width="2.5"/>
          <rect x="13" y="13" width="38" height="38" rx="7" fill="#121418"/>
          ${pips}
        </svg>`;
    }
    case 'old_phone':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <rect x="44" y="4" width="5" height="14" rx="2" fill="#596068"/>
          <rect x="18" y="10" width="28" height="24" rx="4" fill="#89929b" stroke="#3e444b" stroke-width="2"/>
          <rect x="22" y="14" width="20" height="15" rx="2" fill="#92ab8c" stroke="#2c332d" stroke-width="1.5"/>
          <rect x="18" y="35" width="28" height="24" rx="4" fill="#737c85" stroke="#3e444b" stroke-width="2"/>
          <g fill="#d5dce3">
            <rect x="22" y="40" width="5" height="3" rx="1"/><rect x="29.5" y="40" width="5" height="3" rx="1"/><rect x="37" y="40" width="5" height="3" rx="1"/>
            <rect x="22" y="46" width="5" height="3" rx="1"/><rect x="29.5" y="46" width="5" height="3" rx="1"/><rect x="37" y="46" width="5" height="3" rx="1"/>
            <rect x="22" y="52" width="5" height="3" rx="1"/><rect x="29.5" y="52" width="5" height="3" rx="1"/><rect x="37" y="52" width="5" height="3" rx="1"/>
          </g>
        </svg>`;
    case 'gold_chip':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <circle cx="32" cy="32" r="25" fill="#e8be59" stroke="#785110" stroke-width="3"/>
          <circle cx="32" cy="32" r="19" fill="#c9932e" stroke="#fff0b8" stroke-width="2.5" stroke-dasharray="6 4"/>
          <circle cx="32" cy="32" r="13" fill="#f6d881"/>
          <text x="32" y="40" text-anchor="middle" font-size="24" font-weight="900" fill="#4f3106">2</text>
        </svg>`;
    case 'rusty_coin': {
      const isHeads = extra.face !== 'TAILS';
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <circle cx="32" cy="32" r="24" fill="${isHeads ? '#b87246' : '#7b523b'}" stroke="#4d3221" stroke-width="3"/>
          <circle cx="32" cy="32" r="18" fill="none" stroke="#629482" stroke-width="2" stroke-dasharray="5 3"/>
          <circle cx="20" cy="22" r="4" fill="#5e8f7d" opacity="0.55"/>
          <circle cx="44" cy="40" r="5" fill="#5e8f7d" opacity="0.5"/>
          <text x="32" y="39" text-anchor="middle" font-size="20" font-weight="900" fill="${isHeads ? '#ffe5a3' : '#d7c2b6'}">${isHeads ? '앞' : '뒤'}</text>
        </svg>`;
    }
    case 'lottery':
      return `
        <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
          <rect x="6" y="14" width="52" height="36" rx="5" fill="#f5d988" stroke="#855a14" stroke-width="2.5"/>
          <rect x="13" y="25" width="38" height="17" rx="3" fill="#aeb7c0" stroke="#677078" stroke-width="1.5"/>
          <text x="32" y="22.5" text-anchor="middle" font-size="6.5" font-weight="900" fill="#5d3808">LUCKY TICKET</text>
          <text x="32" y="38" text-anchor="middle" font-size="13" font-weight="900" fill="#2d333b">★★★</text>
        </svg>`;
    case 'joker':
      return `
        <svg viewBox="0 0 80 104" xmlns="http://www.w3.org/2000/svg">
          <rect x="6" y="6" width="68" height="92" rx="9" fill="#fdf6e7" stroke="#c9323e" stroke-width="3"/>
          <path d="M18,40 Q28,16 40,34 Q52,16 62,40 L54,44 Q40,36 26,44 Z" fill="#a82032" stroke="#2c1015" stroke-width="2"/>
          <circle cx="18" cy="40" r="4" fill="#f2ca66"/>
          <circle cx="40" cy="22" r="4" fill="#f2ca66"/>
          <circle cx="62" cy="40" r="4" fill="#f2ca66"/>
          <circle cx="40" cy="57" r="17" fill="#fff" stroke="#2a2426" stroke-width="2"/>
          <polygon points="31,52 36,55 31,58" fill="#1b1b20"/>
          <polygon points="49,52 44,55 49,58" fill="#1b1b20"/>
          <circle cx="40" cy="59" r="3.2" fill="#d92b3a"/>
          <path d="M30,64 Q40,74 50,64" fill="none" stroke="#c92434" stroke-width="3" stroke-linecap="round"/>
          <text x="40" y="90" text-anchor="middle" font-size="12" font-weight="900" fill="#9c1b29">JOKER</text>
        </svg>`;
    default:
      return '';
  }
}
