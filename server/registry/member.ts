import { HTTPException } from 'hono/http-exception';
import type { Env } from '../auth.ts';
import { READ_ONLY, SUSPENDED } from './suspend.ts';

// The pages' API answers only a signed-in owner or member of the organization: agent.cloud says which at sign-in, and
// anyone else who signs in gets no role. 401 sends the page to sign-in; 403 says why. REGISTRY_SUSPENDED=read
// (suspend.ts): a change (making or revoking a token, approving a sign-in) is refused; reads go on.
export const member = (c: { get: (k: 'user') => Env['Variables']['user']; req: { method: string } }) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Sign in first.' });
  if (user.role !== 'owner' && user.role !== 'member') throw new HTTPException(403, { message: 'Only people in the organization can use the registry.' });
  if (SUSPENDED === 'read' && c.req.method !== 'GET' && c.req.method !== 'HEAD') throw new HTTPException(403, { message: READ_ONLY, cause: 'read_only' });
  return user;
};
