interface IconProps {
  className?: string;
  size?: number;
}

const baseProps = (size: number = 18) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
});

export function DashboardIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <rect x="3" y="3" width="7" height="9" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
    </svg>
  );
}

export function ProviderIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
    </svg>
  );
}

export function ModelIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
      <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
      <line x1="12" y1="22.08" x2="12" y2="12" />
    </svg>
  );
}

export function UsageIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <line x1="18" y1="20" x2="18" y2="10" />
      <line x1="12" y1="20" x2="12" y2="4" />
      <line x1="6" y1="20" x2="6" y2="14" />
    </svg>
  );
}

export function SettingsIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

export function SearchIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

export function RefreshIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
    </svg>
  );
}

export function CheckIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function CloseIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export function PlusIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

export function ChevronRightIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

export function DatabaseIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
      <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
    </svg>
  );
}

export function ServerIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <rect x="2" y="2" width="20" height="8" rx="2" ry="2" />
      <rect x="2" y="14" width="20" height="8" rx="2" ry="2" />
      <line x1="6" y1="6" x2="6.01" y2="6" />
      <line x1="6" y1="18" x2="6.01" y2="18" />
    </svg>
  );
}

export function ActivityIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
    </svg>
  );
}

export function BarChartIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <line x1="12" y1="20" x2="12" y2="10" />
      <line x1="18" y1="20" x2="18" y2="4" />
      <line x1="6" y1="20" x2="6" y2="16" />
    </svg>
  );
}

export function ZapIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  );
}

export function ShieldIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

export function TerminalIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

export function AuditIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M3 12h4l2.5 6 4-13 2.5 7h4.5" />
    </svg>
  );
}

export function ProfileIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M4 7h7M4 12h7M4 17h7" />
      <circle cx="17.5" cy="7" r="2" />
      <circle cx="17.5" cy="17" r="2" />
    </svg>
  );
}

/** Routing group mark: a branch point fanning one request out to several members. */
export function RouteIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <circle cx="5" cy="12" r="2" />
      <circle cx="19" cy="6" r="2" />
      <circle cx="19" cy="18" r="2" />
      <path d="M7 12h4m0 0 6-6m-6 6 6 6" />
    </svg>
  );
}

/** Playground mark: a chat bubble with a play triangle, for the interactive tester. */
export function PlaygroundIcon({ className, size }: IconProps) {
  return (
    <svg {...baseProps(size)} className={className}>
      <path d="M21 12a8 8 0 0 1-8 8H6l-3 3V12a8 8 0 0 1 8-8h6a8 8 0 0 1 8 8z" />
      <polygon points="11 9.5 15 12 11 14.5" />
    </svg>
  );
}

/**
 * Brand mark: three free-model sources funnel into one hub, which emits one answer.
 * Mirrors resources/icons/brand-glyph.svg, generated by `npm run gen:icons`, and inherits
 * the surrounding text colour so it works on both the white sidebar and the azure plate.
 */
export function BrandLogo({ className, size = 18 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M5.76 4.8L11.52 12" strokeWidth="1.54" />
      <path d="M3.84 12L11.52 12" strokeWidth="1.54" />
      <path d="M5.76 19.2L11.52 12" strokeWidth="1.54" />
      <path d="M11.52 12L18.96 12" strokeWidth="2.3" />
      <circle cx="11.52" cy="12" r="2.52" fill="currentColor" stroke="none" />
      <circle cx="5.76" cy="4.8" r="1.32" fill="currentColor" stroke="none" />
      <circle cx="3.84" cy="12" r="1.32" fill="currentColor" stroke="none" />
      <circle cx="5.76" cy="19.2" r="1.32" fill="currentColor" stroke="none" />
      <circle cx="18.96" cy="12" r="1.8" fill="currentColor" stroke="none" />
    </svg>
  );
}
