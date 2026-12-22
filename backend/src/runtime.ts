import { Readable } from 'node:stream';
import { changes, DocumentSnapshot } from './documents.js';
import { enqueue, sql } from './database.js';

// Bind the shared handler registrations to local HTTP, PostgreSQL and timers.
export function initializeApp() {}
export function setGlobalOptions(_options: unknown) {}
export function onRequest<T>(_options: unknown, handler: T) {
  return handler;
}
export class HttpsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export interface CallableRequest<T = any> {
  auth?: { uid: string; token: { auth_time: number; firebase?: { sign_in_provider?: string } } };
  data: T;
}
export function onCall<T = any>(handler: (request: CallableRequest<T>) => Promise<unknown>) {
  return handler;
}
export function getAuth() {
  return {
    async deleteUsers(ids: string[]) {
      await sql().query('DELETE FROM accounts WHERE uid=ANY($1)', [ids]);
      return { failureCount: 0, errors: [] };
    },
  };
}
export function getStorage() {
  return {
    bucket: () => ({
      file: (name: string) => {
        const read = async (): Promise<Buffer> => {
          const result = await sql().query('SELECT bytes FROM images WHERE name=$1', [name]);
          if (!result.rowCount) throw new HttpsError('not-found', 'No such image');
          return result.rows[0].bytes;
        };
        return {
          exists: async () => [
            !!(await sql().query('SELECT 1 FROM images WHERE name=$1', [name])).rowCount,
          ],
          download: async () => [await read()],
          createReadStream: () =>
            Readable.from(
              (async function* () {
                yield await read();
              })(),
            ),
        };
      },
    }),
  };
}
type Handler<T> = (event: { params: Record<string, string>; data: T }) => Promise<void>;
type Pair = { before: DocumentSnapshot; after: DocumentSnapshot };
function listen(
  template: string,
  handler: (event: Pair, params: Record<string, string>) => Promise<void>,
) {
  const pattern = template.split('/');
  changes.push(async (before, after) => {
    const path = after.ref.path.split('/');
    if (pattern.length !== path.length) return;
    const params: Record<string, string> = {};
    for (const [i, part] of pattern.entries()) {
      if (part.startsWith('{')) params[part.slice(1, -1)] = path[i];
      else if (part !== path[i]) return;
    }
    await handler({ before, after }, params);
  });
}
export function onDocumentWritten(template: string, fn: Handler<Pair>) {
  listen(template, async (data, params) => {
    // Don't hold a database transaction open across a Slack request.
    if (template.endsWith('/accessCodes/{codeId}')) {
      await enqueue('slack', params.orgId);
    } else await fn({ params, data });
  });
}
export function onDocumentCreated(template: string, fn: Handler<DocumentSnapshot>) {
  listen(template, async ({ before, after }, params) => {
    if (!before.exists && after.exists) await fn({ params, data: after });
  });
}
export function onDocumentDeleted(template: string, fn: Handler<DocumentSnapshot>) {
  listen(template, async ({ before, after }, params) => {
    if (before.exists && !after.exists) await fn({ params, data: before });
  });
}
export function onSchedule(
  spec: string | { schedule: string; timeoutSeconds: number },
  run: () => Promise<void>,
) {
  const value = typeof spec === 'string' ? spec : spec.schedule;
  const minutes = value === '0 * * * *' ? 60 : Number(/^every (\d+) minutes$/.exec(value)?.[1]);
  if (!minutes) throw Error('Unsupported schedule ' + value);
  return { minutes, run };
}
