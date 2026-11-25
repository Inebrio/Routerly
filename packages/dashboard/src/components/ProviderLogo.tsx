import { BrandMark, CLAUDE, ICON_BOX, OPENAI, type Mark } from './BrandMark';

/**
 * Brand mark of a provider (connection form, connection page): the table of provider marks over the shared
 * BrandMark (one drawing, with ClientLogo). Glyph where the vendor has an official one that is self-hosted
 * (OpenAI and Anthropic from Simple Icons, CC0; OmniRoute from its own repository, public/favicon.svg, MIT,
 * cheaper-inference/OmniRoute); every other provider gets a monogram of its name on a tile whose colour is
 * derived from its id, so the grid stays consistent and no mark is ever invented for a product.
 */

/** OmniRoute public/favicon.svg (MIT): a hub with six spokes, drawn white on the tile (32x32 box). */
const OMNIROUTE_GLYPH = (
  <>
    <g stroke="#ffffff" strokeWidth="1.2" strokeLinecap="round">
      <line x1="16" y1="13" x2="8" y2="8" />
      <line x1="16" y1="13" x2="24" y2="8" />
      <line x1="16" y1="19" x2="8" y2="24" />
      <line x1="16" y1="19" x2="24" y2="24" />
      <line x1="16" y1="13" x2="16" y2="5" />
      <line x1="16" y1="19" x2="16" y2="27" />
    </g>
    <circle cx="16" cy="16" r="3" />
    <circle cx="8" cy="8" r="2" />
    <circle cx="24" cy="8" r="2" />
    <circle cx="8" cy="24" r="2" />
    <circle cx="24" cy="24" r="2" />
    <circle cx="16" cy="5" r="1.5" />
    <circle cx="16" cy="27" r="1.5" />
  </>
);

const MARKS: Record<string, Mark> = {
  openai: { color: '#10a37f', glyph: { box: ICON_BOX, shapes: <path d={OPENAI} /> } },
  'openai-oauth': { color: '#10a37f', glyph: { box: ICON_BOX, shapes: <path d={OPENAI} /> } },
  'openai-web': { color: '#10a37f', glyph: { box: ICON_BOX, shapes: <path d={OPENAI} /> } },
  anthropic: { color: '#d97757', glyph: { box: ICON_BOX, shapes: <path d={CLAUDE} /> } },
  'anthropic-oauth': { color: '#d97757', glyph: { box: ICON_BOX, shapes: <path d={CLAUDE} /> } },
  'anthropic-web': { color: '#d97757', glyph: { box: ICON_BOX, shapes: <path d={CLAUDE} /> } },
  omniroute: { color: '#d8455a', glyph: { box: '0 0 32 32', shapes: OMNIROUTE_GLYPH } },
};

/** Stable tile colour for a provider without a glyph (same id, same colour, in both themes). */
function monogramColor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 38% 38%)`;
}

const monogram = (label: string): string => {
  const words = label.split(/[\s\-_/.]+/).filter(Boolean);
  return (words.length > 1 ? words[0]![0]! + words[1]![0]! : label.slice(0, 2)).toUpperCase();
};

export function ProviderLogo({ id, label, size = 28 }: { id: string; label: string; size?: number }) {
  return <BrandMark mark={MARKS[id] ?? { color: monogramColor(id), text: monogram(label) }} label={label} size={size} decorative />;
}
