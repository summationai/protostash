// WEB-1: the views npm run build prerenders (web/src/prerender.tsx) and main.tsx hydrates. Only the signed-out page is
// public: the registry's own pages need someone signed in, and stay private. The guide for coding agents (/agents.md) is
// the server's own route (server/agents-md.ts), never prerendered. Nothing is listed for search: no registry is indexed
// (server/visibility.ts).
import { PRODUCT_NAME } from './brand.ts';
import { NotFound } from './NotFound.tsx';
import { SignedOut } from './SignedOut.tsx';

export type View = 'signed-out' | 'not-found';

export const signedOutPage = {
  title: PRODUCT_NAME,
  description: 'A private protobuf registry for the buf CLI. Members sign in to see its modules; coding agents read /agents.md.',
} as const;

// The view the server marked on the root (data-page): the same component renders it at build time and hydrates it.
export const views: Record<View, (props: { name: string }) => React.ReactNode> = {
  'signed-out': ({ name }) => <SignedOut name={name} />,
  'not-found': () => <NotFound />,
};
export const isView = (v: string | null): v is View => v !== null && Object.hasOwn(views, v);
