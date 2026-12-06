import sharp from 'sharp';
import type {
  EmbyCoverPosterSort,
  EmbyCoverRecipe,
} from '../types/cloudsub.ts';
import {
  fetchEmbyViewsWithPostersReal,
  uploadEmbyLibraryCoverReal,
  validateServiceUrl,
} from './drivers.ts';

const W = 1920;
const H = 1080;

const PALETTES = [
  { accent: '#1d4ed8', secondary: '#0ea5e9' },
  { accent: '#be123c', secondary: '#f97316' },
  { accent: '#b45309', secondary: '#f59e0b' },
  { accent: '#047857', secondary: '#14b8a6' },
  { accent: '#4338ca', secondary: '#a855f7' },
  { accent: '#334155', secondary: '#64748b' },
  { accent: '#db2777', secondary: '#fb7185' },
  { accent: '#0f766e', secondary: '#38bdf8' },
];

function escXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function suggestSubtitle(name: string, collectionType?: string): string {
  const n = name.trim();
  if (/动漫|动画|番剧|anime/i.test(n)) return 'ANIME COLLECTION';
  if (/纪录|documentary/i.test(n)) return 'DOCUMENTARY';
  if (/综艺|真人秀|show/i.test(n)) return 'VARIETY SHOWS';
  if (/华语.*电影|国产.*电影/i.test(n)) return 'CHINESE CINEMA';
  if (/欧美.*电影|外语.*电影/i.test(n)) return 'WESTERN CINEMA';
  if (/日韩.*电影/i.test(n)) return 'EAST ASIAN CINEMA';
  if (/国产.*剧|华语.*剧/i.test(n)) return 'CHINESE SERIES';
  if (/欧美.*剧|美剧|英剧/i.test(n)) return 'WESTERN SERIES';
  if (/日韩.*剧|日剧|韩剧/i.test(n)) return 'EAST ASIAN SERIES';
  if (/4k|原盘|remux|高码/i.test(n)) return 'ULTRA HD · 4K';
  if (/儿童|亲子|少儿/i.test(n)) return 'FAMILY & KIDS';
  if (/电影|movie/i.test(n) || collectionType === 'movies') return 'MOVIES';
  if (/剧集|电视|连续剧|tv|series/i.test(n) || collectionType === 'tvshows') return 'TV SERIES';
  return 'MEDIA LIBRARY';
}

function suggestPalette(name: string, idx: number): { accent: string; secondary: string } {
  const n = name.trim();
  if (/动漫|动画|番剧|anime/i.test(n)) return PALETTES[1];
  if (/纪录|documentary/i.test(n)) return PALETTES[2];
  if (/剧集|连续剧|tv|series/i.test(n)) return PALETTES[3];
  if (/电影|movie/i.test(n)) return PALETTES[0];
  if (/4k|原盘|remux/i.test(n)) return PALETTES[4];
  if (/儿童|亲子/i.test(n)) return PALETTES[6];
  return PALETTES[idx % PALETTES.length];
}

export function createServerDefaultRecipe(
  libName: string,
  collectionType: string,
  index: number,
  sort: EmbyCoverPosterSort
): EmbyCoverRecipe {
  const pal = suggestPalette(libName, index);
  const layouts: EmbyCoverRecipe['layout'][] = ['slant_wall', 'fan_deck', 'split_mosaic'];
  const layout = layouts[index % layouts.length];
  return {
    layout,
    background: layout === 'fan_deck' ? 'mesh_gradient' : 'auto_blur',
    titlePosition: layout === 'split_mosaic' ? 'bottom_left' : 'left',
    titleStyle: layout === 'split_mosaic' ? 'glass_card' : 'accent_bar',
    fontFamily: 'heavy',
    texture: 'glow',
    title: libName || '媒体库',
    subtitle: suggestSubtitle(libName, collectionType),
    badgeText: '',
    showCountBadge: true,
    accentColor: pal.accent,
    secondaryColor: pal.secondary,
    posterRadius: 18,
    posterTilt: layout === 'slant_wall' ? -14 : layout === 'fan_deck' ? 10 : 0,
    posterShadow: 65,
    posterScale: 100,
    scrimOpacity: 56,
    blurStrength: 24,
    posterSort: sort,
    selectedPosterIds: [],
  };
}

function safeHex(val: string | undefined, fallback: string): string {
  const clean = String(val || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(clean) ? clean : fallback;
}

async function fetchEmbyImageBuffer(
  embyUrl: string,
  apiKey: string,
  itemId: string,
  imageType: 'Primary' | 'Backdrop' = 'Primary',
  maxWidth = 520
): Promise<Buffer | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(itemId)) return null;
  const base = embyUrl.trim().replace(/\/+$/, '');
  const url = `${base}/emby/Items/${encodeURIComponent(itemId)}/Images/${imageType}?api_key=${encodeURIComponent(apiKey)}&maxWidth=${maxWidth}&quality=88`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (!arr || arr.byteLength < 128) return null;
    return Buffer.from(arr);
  } catch {
    return null;
  }
}

async function toPosterDataUri(buf: Buffer, width: number, height: number): Promise<string | null> {
  try {
    const resized = await sharp(buf)
      .resize(Math.max(64, Math.round(width)), Math.max(64, Math.round(height)), {
        fit: 'cover',
        position: 'centre',
      })
      .jpeg({ quality: 86, mozjpeg: true })
      .toBuffer();
    return `data:image/jpeg;base64,${resized.toString('base64')}`;
  } catch {
    return null;
  }
}

interface PosterCardPlacement {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
  rotate?: number;
  cx?: number;
  cy?: number;
  posterIdx: number;
  label?: string;
}

function buildPosterCardSvg(
  card: PosterCardPlacement,
  dataUris: Array<string | null>,
  accent: string,
  secondary: string,
  isLight: boolean,
  uid: number
): string {
  const uri = dataUris.length > 0 ? dataUris[card.posterIdx % dataUris.length] : null;
  const clipId = `cp_${uid}`;
  const gradId = `pg_${uid}`;
  const r = Math.max(0, Math.min(card.radius, card.w / 2, card.h / 2));
  const rimStroke = isLight ? 'rgba(15,23,42,0.14)' : 'rgba(255,255,255,0.22)';
  const transform =
    card.rotate && card.rotate !== 0
      ? ` transform="rotate(${card.rotate.toFixed(2)} ${(card.cx ?? card.x + card.w / 2).toFixed(1)} ${(card.cy ?? card.y + card.h / 2).toFixed(1)})"`
      : '';

  const fillContent = uri
    ? `<image href="${uri}" x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clipId})"/>`
    : `<defs><linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${card.posterIdx % 2 === 0 ? accent : secondary}" stop-opacity="0.92"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs><rect x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" rx="${r}" fill="url(#${gradId})"/>`;

  return `
    <g${transform} filter="url(#cardShadow)">
      <defs><clipPath id="${clipId}"><rect x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" rx="${r}"/></clipPath></defs>
      <rect x="${card.x}" y="${card.y}" width="${card.w}" height="${card.h}" rx="${r}" fill="#0f172a"/>
      ${fillContent}
      <rect x="${card.x + 1}" y="${card.y + 1}" width="${card.w - 2}" height="${card.h - 2}" rx="${r}" fill="none" stroke="${rimStroke}" stroke-width="2"/>
    </g>`;
}

/**
 * Renders a 1920x1080 PNG Emby library cover purely on the server using Sharp + SVG,
 * honoring saved recipes for scheduled unattended cover updates.
 */
export async function renderServerEmbyCoverPng(params: {
  recipe: EmbyCoverRecipe;
  posterBuffers: Buffer[];
  backdropBuffer?: Buffer | null;
  itemCount: number;
}): Promise<Buffer> {
  const { recipe, posterBuffers, backdropBuffer, itemCount } = params;
  const accent = safeHex(recipe.accentColor, '#1d4ed8');
  const secondary = safeHex(recipe.secondaryColor, '#0ea5e9');
  const isLight = recipe.background === 'frosted_light';
  const scrim = Math.max(0.08, Math.min(0.88, (recipe.scrimOpacity ?? 55) / 100));
  const scale = Math.max(0.75, Math.min(1.25, (recipe.posterScale ?? 100) / 100));
  const rad = Math.max(0, Math.min(36, recipe.posterRadius ?? 18));
  const tilt = Number.isFinite(recipe.posterTilt) ? recipe.posterTilt : -14;

  // 1. Build base 1920x1080 background buffer (supports real gaussian blur on lead image)
  let baseCanvas: ReturnType<typeof sharp>;
  const heroBg = backdropBuffer || posterBuffers[0] || null;
  if ((recipe.background === 'auto_blur' || recipe.background === 'duotone_cinema') && heroBg) {
    const blurSigma = Math.max(
      1,
      Math.min(
        40,
        recipe.layout === 'backdrop_cinema'
          ? Math.round((recipe.blurStrength ?? 22) * 0.45)
          : Math.round((recipe.blurStrength ?? 26) * 0.85)
      )
    );
    let bgPipe = sharp(heroBg).resize(W, H, { fit: 'cover', position: 'centre' });
    if (recipe.background === 'duotone_cinema') {
      bgPipe = bgPipe.grayscale().modulate({ brightness: 0.72 });
    } else {
      bgPipe = bgPipe.modulate({ saturation: 1.18, brightness: 0.8 });
    }
    if (blurSigma >= 1) {
      bgPipe = bgPipe.blur(blurSigma);
    }
    const bgBuf = await bgPipe.png().toBuffer();
    baseCanvas = sharp(bgBuf);
  } else {
    baseCanvas = sharp({
      create: {
        width: W,
        height: H,
        channels: 4,
        background: isLight ? { r: 241, g: 245, b: 249, alpha: 1 } : { r: 9, g: 13, b: 22, alpha: 1 },
      },
    });
  }

  // 2. Pre-encode up to 9 posters into compact JPEGs for SVG embedding
  const dataUris = await Promise.all(
    posterBuffers.slice(0, 9).map((buf) => toPosterDataUri(buf, 340, 500))
  );
  const validUris = dataUris.filter((u): u is string => Boolean(u));

  // 3. Build background atmospheric SVG wash + scrim
  let bgOverlaySvg = '';
  if (recipe.background === 'frosted_light') {
    bgOverlaySvg = `
      <rect width="${W}" height="${H}" fill="url(#lightBg)"/>
      <circle cx="${W * 0.16}" cy="${H * 0.22}" r="${W * 0.48}" fill="url(#orbAccent)" opacity="0.22"/>
      <circle cx="${W * 0.84}" cy="${H * 0.78}" r="${W * 0.46}" fill="url(#orbSecondary)" opacity="0.2"/>
    `;
  } else if (recipe.background === 'mesh_gradient') {
    bgOverlaySvg = `
      <circle cx="${W * 0.18}" cy="${H * 0.25}" r="${W * 0.5}" fill="url(#orbAccent)" opacity="0.72"/>
      <circle cx="${W * 0.78}" cy="${H * 0.2}" r="${W * 0.48}" fill="url(#orbSecondary)" opacity="0.62"/>
      <circle cx="${W * 0.62}" cy="${H * 0.88}" r="${W * 0.48}" fill="url(#orbAccent)" opacity="0.45"/>
      <rect width="${W}" height="${H}" fill="rgba(6,10,20,${(scrim * 0.55).toFixed(2)})"/>
    `;
  } else if (recipe.background === 'dark_obsidian') {
    bgOverlaySvg = `
      <rect width="${W}" height="${H}" fill="url(#obsidianBg)"/>
      <circle cx="${W * 0.22}" cy="${H * 0.15}" r="${W * 0.55}" fill="url(#orbAccent)" opacity="0.28"/>
    `;
  } else {
    bgOverlaySvg = `
      <rect width="${W}" height="${H}" fill="url(#tintWash)"/>
      <rect width="${W}" height="${H}" fill="url(#scrimGrad)"/>
    `;
  }

  // Texture layer
  let textureSvg = '';
  if (recipe.texture === 'grid') {
    const stroke = isLight ? 'rgba(15,23,42,0.055)' : 'rgba(255,255,255,0.045)';
    const lines: string[] = [];
    for (let gx = 72; gx < W; gx += 72) lines.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${H}" stroke="${stroke}" stroke-width="1"/>`);
    for (let gy = 72; gy < H; gy += 72) lines.push(`<line x1="0" y1="${gy}" x2="${W}" y2="${gy}" stroke="${stroke}" stroke-width="1"/>`);
    textureSvg = `<g>${lines.join('')}</g>`;
  } else if (recipe.texture === 'glow') {
    textureSvg = `
      <circle cx="${W * 0.12}" cy="${H * 0.88}" r="${W * 0.42}" fill="url(#orbAccent)" opacity="${isLight ? '0.14' : '0.32'}"/>
      <circle cx="${W * 0.9}" cy="${H * 0.1}" r="${W * 0.36}" fill="url(#orbSecondary)" opacity="${isLight ? '0.12' : '0.26'}"/>
    `;
  }

  // 4. Build Poster Cards per Layout
  let cardsSvg = '';
  let uid = 1;
  if (recipe.layout === 'slant_wall') {
    const cx = recipe.titlePosition === 'center' ? W * 0.5 : W * 0.73;
    const cy = H * 0.52;
    const cardW = 285 * scale;
    const cardH = 420 * scale;
    const gapX = 34 * scale;
    const gapY = 34 * scale;
    const inner: string[] = [];
    let idx = 0;
    for (let col = -1; col <= 1; col++) {
      const colShiftY = (col === 0 ? -42 : col === 1 ? 36 : 18) * scale;
      for (let row = -1; row <= 1; row++) {
        const x = cx + col * (cardW + gapX) - cardW / 2;
        const y = cy + row * (cardH + gapY) - cardH / 2 + colShiftY;
        inner.push(
          buildPosterCardSvg(
            { x, y, w: cardW, h: cardH, radius: rad, posterIdx: idx++ },
            validUris,
            accent,
            secondary,
            isLight,
            uid++
          )
        );
      }
    }
    const fadeSvg =
      recipe.titlePosition !== 'center'
        ? `<rect x="0" y="0" width="${Math.round(W * 0.65)}" height="${H}" fill="url(#titleSideFade)"/>`
        : '';
    cardsSvg = `<g transform="rotate(${tilt.toFixed(2)} ${cx.toFixed(1)} ${cy.toFixed(1)})">${inner.join('')}</g>${fadeSvg}`;
  } else if (recipe.layout === 'fan_deck') {
    const anchorX = recipe.titlePosition === 'center' ? W * 0.5 : W * 0.68;
    const anchorY = H * 0.53;
    const tiltFactor = tilt === 0 ? 10 : tilt;
    const slots = [
      { idx: 4, dx: 240, dy: 44, angle: tiltFactor * 1.65, s: 0.78 },
      { idx: 3, dx: -235, dy: 52, angle: -tiltFactor * 1.45, s: 0.78 },
      { idx: 2, dx: 135, dy: 14, angle: tiltFactor * 0.85, s: 0.89 },
      { idx: 1, dx: -130, dy: 20, angle: -tiltFactor * 0.75, s: 0.89 },
      { idx: 0, dx: 0, dy: -16, angle: tiltFactor * 0.12, s: 1.02 },
    ];
    cardsSvg = slots
      .map((slot) => {
        const cw = 370 * slot.s * scale;
        const ch = 550 * slot.s * scale;
        const cx = anchorX + slot.dx * scale;
        const cy = anchorY + slot.dy * scale;
        return buildPosterCardSvg(
          {
            x: cx - cw / 2,
            y: cy - ch / 2,
            w: cw,
            h: ch,
            radius: rad,
            rotate: slot.angle,
            cx,
            cy,
            posterIdx: slot.idx,
          },
          validUris,
          accent,
          secondary,
          isLight,
          uid++
        );
      })
      .join('');
  } else if (recipe.layout === 'split_mosaic') {
    const margin = 56;
    const gap = 24;
    const rightStart = W * 0.44;
    const rightW = W - rightStart - margin;
    const areaH = H - margin * 2;
    const bigW = rightW * 0.52;
    const smallW = rightW - bigW - gap;
    const smallH = (areaH - gap * 2) / 3;
    const parts = [
      buildPosterCardSvg(
        { x: rightStart, y: margin, w: bigW, h: areaH, radius: rad, posterIdx: 0 },
        validUris,
        accent,
        secondary,
        isLight,
        uid++
      ),
    ];
    for (let row = 0; row < 3; row++) {
      parts.push(
        buildPosterCardSvg(
          {
            x: rightStart + bigW + gap,
            y: margin + row * (smallH + gap),
            w: smallW,
            h: smallH,
            radius: rad,
            posterIdx: row + 1,
          },
          validUris,
          accent,
          secondary,
          isLight,
          uid++
        )
      );
    }
    cardsSvg = parts.join('');
  } else if (recipe.layout === 'filmstrip') {
    const stripOnTop = recipe.titlePosition === 'bottom_left';
    const stripH = Math.round(455 * scale);
    const stripY = stripOnTop ? 88 : H - stripH - 76;
    const holes: string[] = [];
    for (let sx = -20; sx < W + 40; sx += 56) {
      holes.push(`<rect x="${sx}" y="${stripY + 14}" width="28" height="16" rx="4" fill="rgba(255,255,255,0.22)"/>`);
      holes.push(`<rect x="${sx}" y="${stripY + stripH - 30}" width="28" height="16" rx="4" fill="rgba(255,255,255,0.22)"/>`);
    }
    const frameCount = 6;
    const frameGap = 24;
    const frameH = stripH - 88;
    const frameW = Math.round(frameH * 0.72);
    const totalW = frameCount * frameW + (frameCount - 1) * frameGap;
    const startX = (W - totalW) / 2;
    const frames: string[] = [];
    for (let i = 0; i < frameCount; i++) {
      frames.push(
        buildPosterCardSvg(
          {
            x: startX + i * (frameW + frameGap),
            y: stripY + 44,
            w: frameW,
            h: frameH,
            radius: Math.min(rad, 16),
            posterIdx: i,
          },
          validUris,
          accent,
          secondary,
          false,
          uid++
        )
      );
    }
    cardsSvg = `
      <rect x="-40" y="${stripY}" width="${W + 80}" height="${stripH}" fill="rgba(4,7,14,0.86)"/>
      ${holes.join('')}
      ${frames.join('')}
    `;
  } else if (recipe.layout === 'backdrop_cinema') {
    const cardW = 310 * scale;
    const cardH = 465 * scale;
    const p1 = buildPosterCardSvg(
      {
        x: W - 390 - cardW * 0.45,
        y: H * 0.53 - cardH * 0.45,
        w: cardW * 0.9,
        h: cardH * 0.9,
        radius: rad,
        rotate: tilt - 6,
        cx: W - 390,
        cy: H * 0.53,
        posterIdx: 1,
      },
      validUris,
      accent,
      secondary,
      isLight,
      uid++
    );
    const p0 = buildPosterCardSvg(
      {
        x: W - 255 - cardW / 2,
        y: H * 0.5 - cardH / 2,
        w: cardW,
        h: cardH,
        radius: rad,
        rotate: tilt,
        cx: W - 255,
        cy: H * 0.5,
        posterIdx: 0,
      },
      validUris,
      accent,
      secondary,
      isLight,
      uid++
    );
    cardsSvg = `${p1}${p0}`;
  } else {
    // minimal_typo
    const thumbCount = 7;
    const thumbW = Math.round(132 * scale);
    const thumbH = Math.round(196 * scale);
    const gap = 22;
    const totalW = thumbCount * thumbW + (thumbCount - 1) * gap;
    const startX = (W - totalW) / 2;
    const thumbY = H - thumbH - 86;
    const thumbs: string[] = [];
    for (let i = 0; i < thumbCount; i++) {
      thumbs.push(
        buildPosterCardSvg(
          {
            x: startX + i * (thumbW + gap),
            y: thumbY,
            w: thumbW,
            h: thumbH,
            radius: Math.min(rad, 16),
            posterIdx: i,
          },
          validUris,
          accent,
          secondary,
          isLight,
          uid++
        )
      );
    }
    cardsSvg = `
      <rect x="52" y="52" width="${W - 104}" height="${H - 104}" rx="24" fill="none" stroke="${accent}" stroke-opacity="0.32" stroke-width="2"/>
      ${thumbs.join('')}
    `;
  }

  // 5. Typography & Title Frame Layer
  const titleText = (recipe.title || '媒体库').trim();
  const subText = (recipe.subtitle || '').trim().toUpperCase();
  const autoCount = recipe.showCountBadge && itemCount > 0 ? `${itemCount} 部馆藏` : '';
  const metaLine = [(recipe.badgeText || '').trim(), autoCount].filter(Boolean).join('  ·  ');

  const inkPrimary = isLight ? '#0f172a' : '#f8fafc';
  const inkSecondary = isLight ? 'rgba(15,23,42,0.68)' : 'rgba(241,245,249,0.78)';
  const inkMeta = isLight ? 'rgba(15,23,42,0.54)' : 'rgba(226,232,240,0.68)';
  const mainFontSize =
    titleText.length <= 3 ? 128 : titleText.length <= 5 ? 112 : titleText.length <= 8 ? 92 : 76;
  const subFontSize = 30;
  const metaFontSize = 24;
  const fontFamilyStack =
    recipe.fontFamily === 'serif'
      ? "'Noto Serif', 'Liberation Serif', 'Unifont', serif"
      : recipe.fontFamily === 'mono'
        ? "'JetBrains Mono', 'DejaVu Sans Mono', 'Unifont', monospace"
        : "'Noto Sans', 'DejaVu Sans', 'Liberation Sans', 'Unifont', sans-serif";
  const fontWeight = recipe.fontFamily === 'heavy' ? 800 : 700;

  const estMainW = Math.min(W - 240, Math.max(360, titleText.length * mainFontSize * 0.92));
  const blockH = mainFontSize + (subText ? 54 : 0) + (metaLine ? 46 : 0);

  let tx = 112;
  let ty = H / 2 - blockH / 2;
  let anchor: 'start' | 'middle' = 'start';

  if (recipe.titlePosition === 'bottom_left') {
    tx = 112;
    ty = recipe.layout === 'minimal_typo' ? 160 : H - blockH - 118;
  } else if (recipe.titlePosition === 'top_left') {
    tx = 112;
    ty = 118;
  } else if (recipe.titlePosition === 'center') {
    tx = W / 2;
    ty = recipe.layout === 'minimal_typo' ? H * 0.34 - blockH / 2 : H / 2 - blockH / 2;
    anchor = 'middle';
  }

  let titleFrameSvg = '';
  if (recipe.titleStyle === 'glass_card') {
    const padX = 52;
    const padY = 40;
    const cw = Math.min(W - 140, estMainW + padX * 2);
    const ch = blockH + padY * 2;
    const cx = anchor === 'middle' ? tx - cw / 2 : tx - padX * 0.65;
    const cy = ty - padY;
    titleFrameSvg = `<rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="28" fill="${isLight ? 'rgba(255,255,255,0.82)' : 'rgba(15,23,42,0.72)'}" stroke="${isLight ? 'rgba(15,23,42,0.1)' : 'rgba(255,255,255,0.18)'}" stroke-width="2"/>`;
  } else if (recipe.titleStyle === 'accent_bar') {
    if (anchor === 'middle') {
      titleFrameSvg = `<rect x="${tx - 52}" y="${ty - 30}" width="104" height="8" rx="4" fill="url(#barGrad)"/>`;
    } else {
      titleFrameSvg = `<rect x="${tx - 34}" y="${ty + 10}" width="10" height="${Math.max(88, blockH - 16)}" rx="5" fill="url(#barGrad)"/>`;
    }
  } else if (recipe.titleStyle === 'editorial_rule') {
    const rw = Math.min(estMainW + 40, 620);
    const rx = anchor === 'middle' ? tx - rw / 2 : tx;
    const ruleColor = isLight ? 'rgba(15,23,42,0.25)' : 'rgba(255,255,255,0.28)';
    titleFrameSvg = `
      <rect x="${rx}" y="${ty - 26}" width="${rw}" height="2" fill="${ruleColor}"/>
      <rect x="${rx}" y="${ty + blockH + 22}" width="${rw}" height="2" fill="${ruleColor}"/>
      <rect x="${rx}" y="${ty - 27}" width="${Math.min(120, rw * 0.26)}" height="4" fill="${accent}"/>
    `;
  }

  const mainBaselineY = ty + mainFontSize * 0.88;
  let nextY = ty + mainFontSize + 44;
  const subSvg = subText
    ? `<text x="${tx}" y="${nextY}" text-anchor="${anchor}" font-family="${fontFamilyStack}" font-size="${subFontSize}" font-weight="600" letter-spacing="5" fill="${inkSecondary}">${escXml(subText)}</text>`
    : '';
  if (subText) nextY += 44;
  const metaSvg = metaLine
    ? `<text x="${tx}" y="${nextY}" text-anchor="${anchor}" font-family="${fontFamilyStack}" font-size="${metaFontSize}" font-weight="500" fill="${inkMeta}">${escXml(metaLine)}</text>`
    : '';

  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      <defs>
        <linearGradient id="lightBg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#f8fafc"/>
          <stop offset="55%" stop-color="#eef2f6"/>
          <stop offset="100%" stop-color="#e2e8f0"/>
        </linearGradient>
        <linearGradient id="obsidianBg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#090d16"/>
          <stop offset="55%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#070a12"/>
        </linearGradient>
        <radialGradient id="orbAccent" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="${accent}" stop-opacity="1"/>
          <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="orbSecondary" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="${secondary}" stop-opacity="1"/>
          <stop offset="100%" stop-color="${secondary}" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="tintWash" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="${accent}" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="${secondary}" stop-opacity="0.14"/>
        </linearGradient>
        <linearGradient id="scrimGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#070b14" stop-opacity="${Math.min(0.92, scrim + 0.22).toFixed(2)}"/>
          <stop offset="48%" stop-color="#070b14" stop-opacity="${scrim.toFixed(2)}"/>
          <stop offset="100%" stop-color="#070b14" stop-opacity="${(scrim * 0.5).toFixed(2)}"/>
        </linearGradient>
        <linearGradient id="titleSideFade" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="${isLight ? '#f8fafc' : '#070b14'}" stop-opacity="${isLight ? '0.94' : Math.min(0.92, scrim + 0.28).toFixed(2)}"/>
          <stop offset="55%" stop-color="${isLight ? '#f8fafc' : '#070b14'}" stop-opacity="${isLight ? '0.78' : Math.min(0.75, scrim + 0.08).toFixed(2)}"/>
          <stop offset="100%" stop-color="${isLight ? '#f8fafc' : '#070b14'}" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="barGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="${accent}"/>
          <stop offset="100%" stop-color="${secondary}"/>
        </linearGradient>
        <filter id="cardShadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="18" stdDeviation="16" flood-color="#020617" flood-opacity="${isLight ? '0.22' : '0.58'}"/>
        </filter>
      </defs>
      ${bgOverlaySvg}
      ${textureSvg}
      ${cardsSvg}
      ${titleFrameSvg}
      <text x="${tx}" y="${mainBaselineY}" text-anchor="${anchor}" font-family="${fontFamilyStack}" font-size="${mainFontSize}" font-weight="${fontWeight}" fill="${inkPrimary}">${escXml(titleText)}</text>
      ${subSvg}
      ${metaSvg}
    </svg>
  `;

  return await baseCanvas
    .composite([{ input: Buffer.from(svg, 'utf8'), top: 0, left: 0 }])
    .png({ compressionLevel: 8 })
    .toBuffer();
}

export interface AutoCoverUpdateResult {
  ok: boolean;
  totalViews: number;
  updated: number;
  failed: number;
  details: Array<{ libraryId: string; name: string; ok: boolean; msg: string }>;
  msg: string;
}

/**
 * Automatically regenerates and uploads 1920x1080 covers for all Emby media library views
 * using saved Cover Studio recipes (or smart defaults) and fresh posters.
 */
export async function runAutoUpdateEmbyCoversReal(params: {
  embyUrl: string;
  apiKey: string;
  savedRecipes: Record<string, EmbyCoverRecipe>;
  sort: EmbyCoverPosterSort;
  targetLibraryIds?: string[];
}): Promise<AutoCoverUpdateResult> {
  const base = (params.embyUrl || '').trim();
  const key = (params.apiKey || '').trim();
  if (!base || !key) {
    return {
      ok: false,
      totalViews: 0,
      updated: 0,
      failed: 0,
      details: [],
      msg: '未配置 Emby 地址或 API Key，跳过封面定时自动更新',
    };
  }
  const urlChk = validateServiceUrl(base, { allowLan: true });
  if (!urlChk.ok) {
    return {
      ok: false,
      totalViews: 0,
      updated: 0,
      failed: 0,
      details: [],
      msg: `Emby 地址校验失败：${urlChk.reason}`,
    };
  }

  const sortMode: EmbyCoverPosterSort =
    params.sort === 'latest' || params.sort === 'rating' ? params.sort : 'random';

  const fetched = await fetchEmbyViewsWithPostersReal({
    embyUrl: base,
    apiKey: key,
    sortBy: sortMode,
  });

  if (!fetched.ok || fetched.views.length === 0) {
    return {
      ok: false,
      totalViews: 0,
      updated: 0,
      failed: 0,
      details: [],
      msg: fetched.error ? `读取 Emby 媒体库失败：${fetched.error}` : '未读取到可更新封面的 Emby 媒体库分类',
    };
  }

  const targetSet =
    params.targetLibraryIds && params.targetLibraryIds.length > 0
      ? new Set(params.targetLibraryIds)
      : null;
  const views = targetSet
    ? fetched.views.filter((v) => targetSet.has(v.id))
    : fetched.views;

  let updated = 0;
  let failed = 0;
  const details: Array<{ libraryId: string; name: string; ok: boolean; msg: string }> = [];

  for (let i = 0; i < views.length; i++) {
    const view = views[i];
    try {
      const saved = params.savedRecipes?.[view.id];
      const recipe: EmbyCoverRecipe = saved
        ? { ...saved, title: saved.title || view.name }
        : createServerDefaultRecipe(view.name, view.collectionType, i, sortMode);

      // Select poster candidates (if user pinned selectedPosterIds and sort isn't random, honor them; else fresh candidates)
      let orderedPosters = view.posters;
      if (recipe.selectedPosterIds && recipe.selectedPosterIds.length > 0 && sortMode !== 'random') {
        const byId = new Map(view.posters.map((p) => [p.id, p]));
        const picked = recipe.selectedPosterIds
          .map((id) => byId.get(id))
          .filter((p): p is NonNullable<typeof p> => Boolean(p));
        if (picked.length > 0) {
          orderedPosters = [...picked, ...view.posters.filter((p) => !recipe.selectedPosterIds.includes(p.id))];
        }
      }

      // Fetch up to 9 poster buffers in parallel (capped concurrency via Promise.all on slice(0, 9))
      const rawBufs = await Promise.all(
        orderedPosters.slice(0, 9).map((p) => fetchEmbyImageBuffer(base, key, p.id, 'Primary', 520))
      );
      const posterBuffers = rawBufs.filter((b): b is Buffer => Boolean(b));

      const leadWithBackdrop = orderedPosters.find((p) => Boolean(p.backdropUrl));
      const backdropBuffer = leadWithBackdrop
        ? await fetchEmbyImageBuffer(base, key, leadWithBackdrop.id, 'Backdrop', 1280)
        : null;

      const pngBuffer = await renderServerEmbyCoverPng({
        recipe,
        posterBuffers,
        backdropBuffer,
        itemCount: view.itemCount,
      });

      const uploadRes = await uploadEmbyLibraryCoverReal({
        embyUrl: base,
        apiKey: key,
        libraryId: view.id,
        imageBase64: pngBuffer.toString('base64'),
        mimeType: 'image/png',
      });

      if (uploadRes.ok) {
        updated += 1;
        details.push({ libraryId: view.id, name: view.name, ok: true, msg: '已刷新封面' });
      } else {
        failed += 1;
        details.push({ libraryId: view.id, name: view.name, ok: false, msg: uploadRes.msg });
      }
    } catch (err) {
      failed += 1;
      details.push({ libraryId: view.id, name: view.name, ok: false, msg: (err as Error).message });
    }
  }

  const ok = updated > 0 && failed === 0;
  const msg =
    updated > 0
      ? `封面自动更新完成：成功刷新 ${updated}/${views.length} 个 Emby 媒体库封面${failed > 0 ? `（失败 ${failed} 个）` : ''}`
      : `封面自动更新失败：${details[0]?.msg || '未成功上传任何封面'}`;

  return {
    ok,
    totalViews: views.length,
    updated,
    failed,
    details,
    msg,
  };
}
