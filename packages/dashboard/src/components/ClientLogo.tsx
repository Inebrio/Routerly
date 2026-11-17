import type { ReactNode } from 'react';

/**
 * Brand mark for a client in the Connect section.
 *
 * Official glyphs, self-hosted: the path data comes from Simple Icons (CC0)
 * where the client has an entry there, and from the project's own repository
 * for the two that do not (Continue, OpenClaw). Nothing is fetched from a CDN,
 * so the mark is identical offline. Each glyph identifies that vendor's own
 * client only; the trademarks stay with their owners.
 *
 * Every glyph is drawn in white on a rounded tile filled with the brand
 * colour, which keeps the grid consistent and legible in both themes. Only the
 * two generic SDK entries, which stand for no product, fall back to a monogram.
 */

interface Mark {
  color: string;
  /** Official glyph, drawn white. `box` is the viewBox of the source artwork. */
  glyph?: { box: string; shapes: ReactNode };
  /** Monogram text, used when there is no product to show a mark for. */
  text?: string;
}

const CLAUDE = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z';

const OPENAI = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';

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

/** Simple Icons glyphs all ship on the same 24x24 box. */
const ICON_BOX = '0 0 24 24';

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
};

const FALLBACK: Mark = { color: '#64748b', text: '?' };

export function ClientLogo({ id, label, size = 36 }: { id: string; label: string; size?: number }) {
  const mark = MARKS[id] ?? FALLBACK;
  const text = mark.text ?? '';
  // Three-character marks need to shrink to stay inside the tile.
  const fontSize = text.length > 2 ? 30 : 38;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role="img"
      aria-label={`${label} logo`}
      style={{ flexShrink: 0, display: 'block' }}
    >
      {/* The hairline keeps near-black tiles from melting into a dark card. */}
      <rect
        x="1" y="1" width="98" height="98" rx="22"
        fill={mark.color}
        stroke="rgba(127,127,127,0.35)"
        strokeWidth="2"
      />
      {mark.glyph ? (
        // A nested viewport centres and scales any source box to 52 units, so
        // marks that are not 24x24 need no hand-computed transform.
        <svg x="24" y="24" width="52" height="52" viewBox={mark.glyph.box} fill="#ffffff">
          {mark.glyph.shapes}
        </svg>
      ) : (
        <text
          x="50"
          y="50"
          textAnchor="middle"
          dominantBaseline="central"
          fill="#ffffff"
          fontSize={fontSize}
          fontWeight="600"
          fontFamily="system-ui, sans-serif"
          letterSpacing="1"
        >
          {text}
        </text>
      )}
    </svg>
  );
}
