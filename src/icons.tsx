/*
 * TrackerMaster interface icons (owner decision no. 4, 05.12.2026): own outline set drawn for the premium UI
 * mockups (premium-ui-makiety/assets/tm.js), 24×24 grid, stroke 1.75, currentColor. No icon package.
 * Icons are decorative by default (aria-hidden); the control around them carries the accessible name.
 */
const paths = {
  play: <path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2.5" />,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  calendar: <><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /></>,
  chart: <path d="M4 20h16M6.5 16.5v-5M11 16.5V6.5M15.5 16.5v-8M20 16.5v-3" />,
  folder: <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.6l2 2h7.4a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
  sliders: <><path d="M4 6.5h9M17 6.5h3M4 12h3M11 12h9M4 17.5h11M19 17.5h1" /><circle cx="15" cy="6.5" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="17.5" r="2" /></>,
  coin: <><rect x="3" y="6.5" width="18" height="11" rx="2.5" /><circle cx="12" cy="12" r="2.4" /><path d="M6.5 9.5v.01M17.5 14.5v.01" /></>,
  tag: <><path d="M3.5 12.2V5a1.5 1.5 0 0 1 1.5-1.5h7.2l8.3 8.3a1.5 1.5 0 0 1 0 2.1l-6.9 6.9a1.5 1.5 0 0 1-2.1 0z" /><circle cx="8" cy="8" r="1.3" /></>,
  more: <><circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none" /></>,
  edit: <><path d="M4 20h4L19.2 8.8a2 2 0 0 0 0-2.8l-1.2-1.2a2 2 0 0 0-2.8 0L4 16z" /><path d="M14 6.5l3.5 3.5" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>,
  down: <path d="M6.5 9.5l5.5 5.5 5.5-5.5" />,
  up: <path d="M6.5 14.5L12 9l5.5 5.5" />,
  left: <path d="M14.5 6.5L9 12l5.5 5.5" />,
  right: <path d="M9.5 6.5L15 12l-5.5 5.5" />,
  x: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  info: <><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5M12 7.8v.01" /></>,
  undo: <><path d="M9 14.5L4.5 10 9 5.5" /><path d="M4.5 10h10a5 5 0 0 1 0 10h-3" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></>,
  moon: <path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  archive: <><rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2" /><path d="M5.5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9M10 13h4" /></>,
  widget: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><rect x="12" y="12" width="6" height="4.5" rx="1" /></>,
  keyboard: <><rect x="2.5" y="6" width="19" height="12" rx="2.5" /><path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M7.5 14h9" /></>,
  alert: <><path d="M10.3 4.6L2.9 17.5A2 2 0 0 0 4.6 20.5h14.8a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0z" /><path d="M12 9.5v4M12 16.8v.01" /></>,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><path d="M15.5 4.6a3.5 3.5 0 0 1 0 6.8M21 20c0-2.6-1.6-4.9-4-5.7" /></>,
  download: <path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" />,
  filter: <path d="M4 5.5h16l-6.2 7.3v5.7l-3.6 1.5v-7.2z" />,
  switch: <path d="M7 7.5h12l-3.5-3.5M17 16.5H5l3.5 3.5" />,
} satisfies Record<string, JSX.Element>;

export type IconName = keyof typeof paths;
export const ICON_NAMES = Object.keys(paths) as IconName[];

const filled = new Set<IconName>(['play', 'stop']);

export function Icon({ name, size = 16, className }: { name: IconName; size?: 16 | 18 | 20; className?: string }) {
  const fill = filled.has(name);
  return <svg className={`icon${className ? ` ${className}` : ''}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false"
    fill={fill ? 'currentColor' : 'none'} stroke={fill ? 'none' : 'currentColor'} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

/*
 * The TrackerMaster mark, concept A "Pierścień" (owner decision 06.12.2026): a white 3/4 ring and a Teal Glint dot on
 * a midnight rounded plate. The geometry is the 32 px+ master of the app icon (src-tauri/icons/source/app-large.svg,
 * PR #111); a thin light edge keeps the plate visible on the midnight sidebar. Decorative: the product name is text.
 */
export function BrandMark({ size = 32 }: { size?: 24 | 32 }) {
  return <svg className="brand-mark" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="tm-brand-plate" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#1f4d54" />
        <stop offset="1" stopColor="#102b34" />
      </linearGradient>
    </defs>
    <rect x="2" y="2" width="44" height="44" rx="11" fill="url(#tm-brand-plate)" stroke="rgba(255, 255, 255, 0.16)" strokeWidth="1.5" />
    <path d="M24 11.5A12.5 12.5 0 1 1 11.5 24" fill="none" stroke="#ffffff" strokeWidth="5" strokeLinecap="round" />
    <circle cx="15.161" cy="15.161" r="3.6" fill="#1bb5b2" />
  </svg>;
}
