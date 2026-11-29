import type { ReactNode } from 'react';
import { BrandMark, CLAUDE, ICON_BOX, OPENAI, type Mark } from './BrandMark';

/**
 * Brand mark for a client in the Connect section: the table of client marks over the shared BrandMark.
 * The glyphs of Continue and OpenClaw come from the projects' own repositories; the two generic SDK entries,
 * which stand for no product, use a text monogram, as does Microsoft 365 Copilot (no vendor glyph is copied).
 */

/** continuedev/continue, docs/logo/light.svg. Wider than tall, hence its own box. */
const CONTINUE = 'M20.5286 3.26811L19.1512 5.65694L22.6328 11.6849C22.6582 11.7306 22.6735 11.7866 22.6735 11.8374C22.6735 11.8882 22.6582 11.9441 22.6328 11.9899L19.1512 18.0229L20.5286 20.4117L25.4791 11.8374L20.5286 3.26303V3.26811ZM18.6176 5.3469L19.995 2.95807H17.2402L15.8628 5.3469H18.6227H18.6176ZM15.8577 5.96697L19.075 11.5324H21.8298L18.6176 5.96697H15.8577ZM18.6176 17.7179L21.8298 12.1474H19.075L15.8577 17.7179H18.6176ZM15.8577 18.338L17.2351 20.7167H19.9899L18.6125 18.338H15.8526H15.8577ZM6.52098 21.3063C6.46507 21.3063 6.41424 21.291 6.3685 21.2656C6.32276 21.2402 6.28209 21.1995 6.25668 21.1538L2.77002 15.1207H0.0152482L4.9657 23.69H14.8615L13.4841 21.3063H6.52606H6.52098ZM14.0178 20.9962L15.3952 23.38L16.7726 20.9911L15.3952 18.6023L14.0178 20.9911V20.9962ZM14.8615 18.2974H8.43712L7.05973 20.6862H13.4841L14.8615 18.2974ZM7.89836 17.9924L4.68108 12.4219L3.30369 14.8107L6.52098 20.3812L7.89836 17.9924ZM0.0101654 14.5007H2.76494L4.14232 12.1118H1.39263L0.0101654 14.5007ZM6.24143 2.5413C6.26685 2.49556 6.30751 2.4549 6.35325 2.42948C6.399 2.40407 6.4549 2.38882 6.50573 2.38882H13.474L14.8514 0H4.95045L0 8.57435H2.75477L6.23127 2.54638L6.24143 2.5413ZM4.14232 11.5782L2.76494 9.18934H0.0101654L1.38755 11.5782H4.14232ZM6.51081 3.31386L3.29861 8.8793L4.67599 11.2681L7.8882 5.70268L6.51081 3.31386ZM13.4791 3.00382H7.04448L8.42187 5.39264H14.8564L13.4791 3.00382ZM15.3952 5.0826L16.7675 2.69886L15.3952 0.310038L14.0178 2.69378L15.3952 5.0826Z';

/** Midpoint of the lobster gradient (#ff4d4d to #991b1b) used by the OpenClaw mascot. */
const OPENCLAW_RED = '#cc3333';

/**
 * openclaw/openclaw, apps/linux/src-tauri/icons/tray-template.svg: the mascot
 * at rest. The source knocks the eyes out with a mask; here they are simply
 * filled with the tile colour, which looks the same and needs no unique id per
 * rendered tile.
 */
const OPENCLAW_SHAPES = (
  <>
    <g fill="none" stroke="#ffffff" strokeWidth="2.07" strokeLinecap="round">
      <path d="M6.926 4.563 Q6.149 1.35 3.816 1.62" />
      <path d="M11.074 4.563 Q11.851 1.35 14.184 1.62" />
    </g>
    <rect x="5.4" y="12.96" width="2.52" height="3.24" rx="1.26" />
    <rect x="10.08" y="12.96" width="2.52" height="3.24" rx="1.26" />
    <circle cx="2.7" cy="9.59" r="1.8" />
    <circle cx="15.3" cy="9.59" r="1.8" />
    <ellipse cx="9" cy="8.64" rx="6.48" ry="5.94" />
    <g fill={OPENCLAW_RED}>
      <ellipse cx="6.149" cy="7.69" rx="1.426" ry="1.544" />
      <ellipse cx="11.851" cy="7.69" rx="1.426" ry="1.544" />
    </g>
    <circle cx="5.522" cy="7.134" r="0.741" />
    <circle cx="11.224" cy="7.134" r="0.741" />
  </>
);

const MARKS: Record<string, Mark> = {
  'claude-code': { color: '#d97757', glyph: { box: ICON_BOX, shapes: <path d={CLAUDE} /> } },
  'claude-desktop': { color: '#d97757', glyph: { box: ICON_BOX, shapes: <path d={CLAUDE} /> } },
  'chatgpt-desktop': { color: '#000000', glyph: { box: ICON_BOX, shapes: <path d={OPENAI} /> } },
  codex: { color: '#000000', glyph: { box: ICON_BOX, shapes: <path d={OPENAI} /> } },
  opencode: { color: '#000000', glyph: { box: ICON_BOX, shapes: <path d="M22 24H2V0h20zM17 4.8H7v14.4h10z" /> } },
  cursor: {
    color: '#000000',
    glyph: {
      box: ICON_BOX,
      shapes: <path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23" />,
    },
  },
  cline: {
    color: '#18181b',
    glyph: {
      box: ICON_BOX,
      shapes: <path d="m23.365 13.556-1.442-2.895V8.994c0-2.764-2.218-5.002-4.954-5.002h-2.464c.178-.367.276-.779.276-1.213A2.77 2.77 0 0 0 12.018 0a2.77 2.77 0 0 0-2.763 2.779c0 .434.098.846.276 1.213H7.067c-2.736 0-4.954 2.238-4.954 5.002v1.667L.64 13.549c-.149.29-.149.636 0 .927l1.472 2.855v1.667C2.113 21.762 4.33 24 7.067 24h9.902c2.736 0 4.954-2.238 4.954-5.002V17.33l1.44-2.865c.143-.286.143-.622.002-.91m-12.854 2.36a2.27 2.27 0 0 1-2.261 2.273 2.27 2.27 0 0 1-2.261-2.273v-4.042A2.27 2.27 0 0 1 8.249 9.6a2.267 2.267 0 0 1 2.262 2.274zm7.285 0a2.27 2.27 0 0 1-2.26 2.273 2.27 2.27 0 0 1-2.262-2.273v-4.042A2.267 2.267 0 0 1 15.535 9.6a2.267 2.267 0 0 1 2.261 2.274z" />,
    },
  },
  zed: {
    color: '#084ccf',
    glyph: {
      box: ICON_BOX,
      shapes: <path d="M2.25 1.5a.75.75 0 0 0-.75.75v16.5H0V2.25A2.25 2.25 0 0 1 2.25 0h20.095c1.002 0 1.504 1.212.795 1.92L10.764 14.298h3.486V12.75h1.5v1.922a1.125 1.125 0 0 1-1.125 1.125H9.264l-2.578 2.578h11.689V9h1.5v9.375a1.5 1.5 0 0 1-1.5 1.5H5.185L2.562 22.5H21.75a.75.75 0 0 0 .75-.75V5.25H24v16.5A2.25 2.25 0 0 1 21.75 24H1.655C.653 24 .151 22.788.86 22.08L13.19 9.75H9.75v1.5h-1.5V9.375A1.125 1.125 0 0 1 9.375 8.25h5.314l2.625-2.625H5.625V15h-1.5V5.625a1.5 1.5 0 0 1 1.5-1.5h13.19L21.438 1.5z" />,
    },
  },
  openclaw: { color: OPENCLAW_RED, glyph: { box: '0 0 18 18', shapes: OPENCLAW_SHAPES } },
  continue: { color: '#000000', glyph: { box: '0 0 26 24', shapes: <path d={CONTINUE} /> } },
  'generic-openai': { color: '#0f766e', text: 'API' },
  'generic-anthropic': { color: '#a3552f', text: 'API' },
  // No vendor glyph is copied here: a text monogram on a tile coloured from the id, as the generic entries.
  'microsoft-copilot': { color: '#0f6cbd', text: 'M365' },
};

const FALLBACK: Mark = { color: '#64748b', text: '?' };

export function ClientLogo({ id, label, size = 36 }: { id: string; label: string; size?: number }) {
  return <BrandMark mark={MARKS[id] ?? FALLBACK} label={label} size={size} />;
}
