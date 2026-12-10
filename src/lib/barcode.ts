/**
 * Pure TypeScript deterministic Code-128B Barcode SVG generator
 * Renders crisp, offline-capable 1D vector barcodes for Asset Labels & Cards.
 */

// Standard Code 128 bar-space module widths for codes 0..106 (each 6 digits sum to 11; 106 Stop has 7 digits sum 13)
const CODE128_PATTERNS: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

function encodeCode128B(input: string): number[] {
  const sanitized = (input || 'INA-000001')
    .split('')
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code <= 126 ? code - 32 : 13; // '-' fallback for unsupported chars
    });

  const START_B = 104;
  const STOP = 106;
  let checksum = START_B;
  const codes = [START_B];

  sanitized.forEach((val, idx) => {
    codes.push(val);
    checksum += val * (idx + 1);
  });

  codes.push(checksum % 103);
  codes.push(STOP);
  return codes;
}

export function generateCode128SvgDataUrl(
  value: string,
  options: { height?: number; barWidth?: number; showLabel?: boolean } = {}
): string {
  const cleanText = String(value || '').trim() || 'INA-000001';
  const height = options.height ?? 44;
  const barWidth = options.barWidth ?? 1.75;
  const showLabel = options.showLabel ?? true;

  const codes = encodeCode128B(cleanText);
  const quietModules = 10;
  let cursor = quietModules;
  const rects: string[] = [];

  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code] || CODE128_PATTERNS[0];
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]);
      const isBar = i % 2 === 0;
      if (isBar) {
        rects.push(`<rect x="${(cursor * barWidth).toFixed(2)}" y="4" width="${(w * barWidth).toFixed(2)}" height="${height}" fill="#0f172a"/>`);
      }
      cursor += w;
    }
  }

  const totalWidth = (cursor + quietModules) * barWidth;
  const totalHeight = showLabel ? height + 20 : height + 8;
  const escapedText = cleanText
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const labelSvg = showLabel
    ? `<text x="${(totalWidth / 2).toFixed(2)}" y="${height + 16}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="10" font-weight="700" fill="#1e293b">${escapedText}</text>`
    : '';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(totalWidth)}" height="${totalHeight}" viewBox="0 0 ${totalWidth.toFixed(2)} ${totalHeight}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/>${rects.join('')}${labelSvg}</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
