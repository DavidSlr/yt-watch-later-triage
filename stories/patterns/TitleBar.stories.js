import { html } from 'lit';
import '../../components/wla-chip.js';
import '../../components/wla-button.js';

export default {
  title: 'Patterns/Title Bar',
  tags: ['autodocs'],
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { height: '72px' },
      description: { component: 'The extension\'s top bar — logo, title, video-count [`wla-chip`](?path=/story/components-chip--default), and a settings [`wla-button`](?path=/story/components-button--default). Mirrors the real markup in `pages/watchlater.html`. The debug button only appears after a fetch error, so it\'s off by default here.' },
    },
  },
};

const logoIcon = html`<svg viewBox="0 0 1024 1024" fill="none" width="26" height="26" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
  <rect width="1024" height="1024" rx="205" fill="#229c8f"/>
  <g fill="#fff">
    <path d="M256 295A62 62 0 0 1 349.6 241.7L490.4 325.3 392 360 576 425 640 608 696.2 447.4 750.6 479.7A62 62 0 0 1 750.6 586.4L349.6 823.4A62 62 0 0 1 256 770Z"/>
    <path fill="#b5f2e6" d="M640 196 683 317 804 360 683 403 640 524 597 403 476 360 597 317Z"/>
    <path fill="#b5f2e6" d="M778.5 164 795 208 838.5 224 795 240 778.5 284 762 240 718.5 224 762 208Z"/>
  </g>
</svg>`;

const barStyles = html`
  <style>
    /* Layout only — colors/spacing/type come from tokens.css via the
       component styles and CSS custom properties, same as the real page. */
    .title-bar {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: var(--header-h, 56px);
      padding: 0 var(--space-5, 20px);
      background: var(--color-bg, #0f0f0f);
      border-bottom: 1px solid var(--color-border, #2e2e2e);
      gap: var(--space-4, 16px);
      box-sizing: border-box;
    }
    .header-left { display: flex; align-items: center; gap: 10px; }
    .header-right { display: flex; align-items: center; gap: var(--space-3, 12px); }
    h1 {
      font-size: var(--font-size-xl, 1.25rem);
      font-weight: var(--font-weight-bold, 700);
      color: var(--color-text, #e8e8e8);
      white-space: nowrap;
      margin: 0;
    }
    .debug-btn {
      display: inline-flex;
      align-items: center;
      gap: var(--space-2, 8px);
      padding: var(--space-2, 8px) var(--space-4, 16px);
      border-radius: var(--radius, 8px);
      cursor: pointer;
      font-size: var(--font-size-base, 0.875rem);
      font-weight: var(--font-weight-semibold, 600);
      font-family: inherit;
      white-space: nowrap;
      background: var(--color-surface, #1a1a1a);
      color: #eab308;
      border: 1px solid #6b5a20;
    }
  </style>
`;

const bar = ({ count = null, showDebug = false } = {}) => html`
  ${barStyles}
  <header class="title-bar">
    <div class="header-left">
      ${logoIcon}
      <h1>Watch Later</h1>
      ${count != null ? html`<wla-chip value=${`${count} video${count !== 1 ? 's' : ''}`}></wla-chip>` : ''}
    </div>
    <div class="header-right">
      ${showDebug ? html`<button class="debug-btn">⚠ Copy debug info</button>` : ''}
      <wla-button variant="secondary" icon="settings" icon-only label="AI settings" title="AI settings"></wla-button>
    </div>
  </header>
`;

export const Default = {
  name: 'Default (loaded)',
  render: () => bar({ count: 47 }),
};

export const Initial = {
  name: 'Initial (no count yet)',
  render: () => bar(),
};

export const Empty = {
  name: 'Empty list',
  render: () => bar({ count: 0 }),
};

export const WithDebugButton = {
  name: 'After a fetch error',
  parameters: { docs: { description: { story: 'The debug button appears in the header only once a fetch/parse error has occurred, so its data can be copied for a bug report.' } } },
  render: () => bar({ count: 47, showDebug: true }),
};
