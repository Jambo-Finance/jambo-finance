// Static Lucide geometry from the live canvas; retain the packaged ISC notice.
const landingSymbolPaths = {
  "lock-keyhole": <><rect width="18" height="11" x="3" y="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /><circle cx="12" cy="16" r="1" /></>,
  "user-round-check": <><path d="M2 21a8 8 0 0 1 13.3-6" /><circle cx="10" cy="7" r="4" /><path d="m16 19 2 2 4-4" /></>,
  "hand-heart": <><path d="M11 14.5 9.5 13A2.5 2.5 0 0 1 13 9.5 2.5 2.5 0 0 1 16.5 13L12 17.5Z" /><path d="M3 12v7h4l5 3 9-4v-2a2 2 0 0 0-2.8-1.8L13 16" /></>,
  "file-search": <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h7M14 2v6h6M18 18l4 4" /><circle cx="16" cy="16" r="3" /></>,
  "folder-lock": <><path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v3" /><rect width="8" height="6" x="12" y="15" rx="1" /><path d="M14 15v-1a2 2 0 0 1 4 0v1" /></>,
};

export type LandingSymbolName = keyof typeof landingSymbolPaths;

export function LandingSymbol({ name }: { name: LandingSymbolName }) {
  return (
    <svg className="jambo-finance-continuation-symbol" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {landingSymbolPaths[name]}
    </svg>
  );
}
