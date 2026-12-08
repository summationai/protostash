// Brand mark and wordmark lockup. Colors come from CSS variables (--logo-brace, --logo-stash)
// so the same inline SVG works seamlessly in light and dark mode.
import { PRODUCT_NAME } from './brand.ts';

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg
      className={className ? `ps-logo-mark ${className}` : 'ps-logo-mark'}
      viewBox="48 48 416 416"
      fill="none"
      aria-hidden="true"
    >
      <path
        fill="var(--logo-brace)"
        d="M174 84h-22c-34 0-52 18-52 52v66c0 18-9 28-26 32l-10 2.5c-4.7 1.2-8 5.4-8 10.2v18.6c0 4.8 3.3 9 8 10.2l10 2.5c17 4 26 14 26 32v66c0 34 18 52 52 52h22c6.6 0 12-5.4 12-12v-20c0-6.6-5.4-12-12-12h-14c-11 0-16-5-16-16v-64c0-25-11-41-31-48 20-7 31-23 31-48v-64c0-11 5-16 16-16h14c6.6 0 12-5.4 12-12V96c0-6.6-5.4-12-12-12Z"
      />
      <path
        fill="var(--logo-brace)"
        d="M338 84h22c34 0 52 18 52 52v66c0 18 9 28 26 32l10 2.5c4.7 1.2 8 5.4 8 10.2v18.6c0 4.8-3.3 9-8 10.2l-10 2.5c-17 4-26 14-26 32v66c0 34-18 52-52 52h-22c-6.6 0-12-5.4-12-12v-20c0-6.6 5.4-12 12-12h14c11 0 16-5 16-16v-64c0-25 11-41 31-48-20-7-31-23-31-48v-64c0-11-5-16-16-16h-14c-6.6 0-12-5.4-12-12V96c0-6.6 5.4-12 12-12Z"
      />
      <rect x="184" y="144" width="144" height="48" rx="12" fill="var(--logo-stash)" />
      <rect x="154" y="232" width="204" height="48" rx="12" fill="var(--logo-stash)" />
      <rect x="184" y="320" width="144" height="48" rx="12" fill="var(--logo-stash)" />
    </svg>
  );
}

export function Logo({ size = 'sm', className }: { size?: 'sm' | 'hero'; className?: string }) {
  const cls = className ? `ps-logo ps-logo-${size} ${className}` : `ps-logo ps-logo-${size}`;
  return (
    <span className={cls}>
      <LogoMark />
      <span className="ps-logo-word">{PRODUCT_NAME}</span>
    </span>
  );
}
