import React from 'react';

const paths = {
  logo: <path d="M12 2 3 7v10l9 5 9-5V7l-9-5zm0 2.3 6.7 3.7L12 11.7 5.3 8 12 4.3zM5 9.7l6 3.3v6.7l-6-3.3V9.7zm8 10v-6.7l6-3.3v6.7l-6 3.3z" />,
  database: <path d="M12 3c-4.4 0-8 1.3-8 3v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6c0-1.7-3.6-3-8-3zm0 2c3.9 0 6 1.1 6 1s-2.1 1-6 1-6-1.1-6-1 2.1-1 6-1zm6 13c0-.1-2.1 1-6 1s-6-1.1-6-1v-2.3c1.5.8 3.7 1.3 6 1.3s4.5-.5 6-1.3V18zm0-5c0-.1-2.1 1-6 1s-6-1.1-6-1v-2.3c1.5.8 3.7 1.3 6 1.3s4.5-.5 6-1.3V13zm0-5c0-.1-2.1 1-6 1s-6-1.1-6-1V9.7c1.5.8 3.7 1.3 6 1.3s4.5-.5 6-1.3V8z" />,
  chat: <path d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 1-2zm3 6v2h10V9H7zm0 4v2h7v-2H7z" />,
  chart: <path d="M4 20V10h3v10H4zm6.5 0V4h3v16h-3zM17 20v-7h3v7h-3zM2 22h20v-1H2v1z" />,
  settings: <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0 6a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm9.4-2c0-.5 0-1-.1-1.5l2-1.6-2-3.4-2.4 1a8.6 8.6 0 0 0-2.6-1.5L16 2h-4l-.4 2.6a8.6 8.6 0 0 0-2.6 1.5l-2.4-1-2 3.4 2 1.6a9 9 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a8.6 8.6 0 0 0 2.6 1.5L12 22h4l.4-2.6a8.6 8.6 0 0 0 2.6-1.5l2.4 1 2-3.4-2-1.6c0-.5.1-1 .1-1.5z" />,
  plus: <path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5z" />,
  search: <path d="M10 2a8 8 0 1 0 4.9 14.3l5.4 5.4 1.4-1.4-5.4-5.4A8 8 0 0 0 10 2zm0 2a6 6 0 1 1 0 12 6 6 0 0 1 0-12z" />,
  upload: <path d="M12 3 6 9h4v6h4V9h4l-6-6zM4 17v3h16v-3h2v5H2v-5h2z" />,
  file: <path d="M6 2h9l5 5v15H6V2zm8 1.5V8h4.5L14 3.5zM8 12v2h8v-2H8zm0 4v2h8v-2H8z" />,
  trash: <path d="M9 3h6l1 2h4v2H4V5h4l1-2zM6 8h12l-1 13H7L6 8zm4 2v9h1v-9h-1zm3 0v9h1v-9h-1z" />,
  edit: <path d="m4 16 10.5-10.5 4 4L8 20H4v-4zm12.7-12.7 1.4-1.4a1.5 1.5 0 0 1 2.1 0l1.9 1.9a1.5 1.5 0 0 1 0 2.1l-1.4 1.4-4-4z" />,
  refresh: <path d="M12 4a8 8 0 0 1 7.4 5H17v2h6V5h-2v2.3A10 10 0 0 0 2 12h2a8 8 0 0 1 8-8zm8 8a8 8 0 0 1-15.4 3H7v-2H1v6h2v-2.3A10 10 0 0 0 22 12h-2z" />,
  close: <path d="m6.4 5 5.6 5.6L17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4 6.4 5z" />,
  check: <path d="m9.5 16.2-4.2-4.2L4 13.4l5.5 5.5L20 8.4 18.6 7l-9.1 9.2z" />,
  warn: <path d="M12 2 1 21h22L12 2zm1 14v2h-2v-2h2zm0-7v5h-2V9h2z" />,
  info: <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z" />,
  more: <path d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z" />,
  send: <path d="M2 21 23 12 2 3v7l15 2-15 2v7z" />,
  stop: <path d="M6 6h12v12H6V6z" />,
  book: <path d="M4 3h7v18H4V3zm9 0h7v18h-7V3zM6 5v2h3V5H6zm9 0v2h3V5h-3z" />,
  spark: <path d="M12 2 9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z" />,
  doc: <path d="M5 2h10l4 4v16H5V2zm9 1.8V7h3.2L14 3.8zM8 11v2h8v-2H8zm0 4v2h6v-2H8z" />,
  layers: <path d="m12 2 10 6-10 6L2 8l10-6zm-7.3 9.4L12 15.8l7.3-4.4L22 13l-10 6-10-6 2.7-1.6zm0 5L12 20.8l7.3-4.4L22 18l-10 6-10-6 2.7-1.6z" />,
  bolt: <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z" />,
  download: <path d="M12 3v10.2l3.6-3.6L17 11l-5 5-5-5 1.4-1.4 3.6 3.6V3h2zM4 18h16v3H4v-3z" />,
  play: <path d="M7 4v16l13-8L7 4z" />,
  link: <path d="M10.6 13.4a1 1 0 0 1 0-1.4l2.8-2.8a1 1 0 1 1 1.4 1.4L12 13.4a1 1 0 0 1-1.4 0zM8 16a4 4 0 0 1 0-5.7l2-2 1.4 1.4-2 2a2 2 0 0 0 2.9 2.9l2-2L15.7 14l-2 2A4 4 0 0 1 8 16zm8-8a4 4 0 0 1 0 5.7l-2 2-1.4-1.4 2-2a2 2 0 0 0-2.9-2.9l-2 2L8.3 10l2-2A4 4 0 0 1 16 8z" />,
  menu: <path d="M3 6h18v2H3V6zm0 5h18v2H3v-2zm0 5h18v2H3v-2z" />,
  chevron: <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />,
  folder: <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z" />,
  shield: <path d="M12 2 4 5v6c0 5.2 3.4 9.7 8 11 4.6-1.3 8-5.8 8-11V5l-8-3zm-1 13.6-3.5-3.5 1.4-1.4 2.1 2.1 4.9-4.9 1.4 1.4-6.3 6.3z" />,
  clock: <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 5h-2v6l4.7 2.8 1-1.7-3.7-2.2V7z" />,
  copy: <path d="M8 2h12v14h-2V4H8V2zM4 6h12v16H4V6zm2 2v12h8V8H6z" />,
  eye: <path d="M12 5c5 0 9 4.5 10 7-1 2.5-5 7-10 7S3 14.5 2 12c1-2.5 5-7 10-7zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0 2.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" />,
  thumbup: <path d="M2 10h4v11H2V10zm6 11h9.3a2 2 0 0 0 2-1.6l1.6-7A2 2 0 0 0 18.9 10H14l.9-4.4A1.8 1.8 0 0 0 13.1 3.5c-.6 0-1.1.3-1.4.9L8 10.5V21z" />,
  thumbdown: <path d="M22 14h-4V3h4v11zm-6-11H6.7a2 2 0 0 0-2 1.6l-1.6 7A2 2 0 0 0 5.1 14H10l-.9 4.4a1.8 1.8 0 0 0 1.8 2.1c.6 0 1.1-.3 1.4-.9l3.7-6.1V3z" />,
};

export default function Icon({ name, size = 18, className = '', style }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      {paths[name] || paths.info}
    </svg>
  );
}
