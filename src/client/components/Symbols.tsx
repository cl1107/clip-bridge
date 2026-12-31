export function Mark() {
  return (
    <svg className="brand-mark" viewBox="0 0 44 44" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="26" height="33" rx="7" fill="#83caff"/>
      <rect x="14" y="8" width="28" height="34" rx="7" fill="#0091FF"/>
      <path d="M10 17h21l-5-5m8 15H13l5 5" stroke="white" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
}

const paths = {
  code: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  link: 'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3m2-4 3-3a4 4 0 0 0-6-6l-3 3',
  check: 'M4 12l5 5L20 6',
  edit: 'M5 15L17 3l4 4L9 19l-6 2zM14 6l4 4',
  paste: 'M8 5H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h8M16 5h2a2 2 0 0 1 2 2v1M8 3h8v4H8zM11 11h10v11H11z',
  image: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 4 4 5-6 4 5M8 7a1 1 0 1 0 .01 0',
  file: 'M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5',
  download: 'M12 3v12m0 0l-5-5m5 5l5-5M4 19h16',
  send: 'M3 4l18 8-18 8 3-8zM6 12h14',
  copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  text: 'M5 7V4h14v3M12 4v16m-4 0h8',
  sync: 'M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  plus: 'M4 12h16M12 4v16',
  close: 'M6 6l12 12M18 6L6 18',
  down: 'M6 9l6 6 6-6',
  next: 'M9 6l6 6-6 6',
  device: 'M3 4h18v13H3zM12 17v3m-5 0h10',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
};

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" width="18" height="18" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
      <path d={paths[name]} />
    </svg>
  );
}
