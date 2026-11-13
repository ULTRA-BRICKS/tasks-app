import { AppError, assert } from './core/errors.mjs';
import { validate } from '../contracts/validate.mjs';

// Only trust the provider's source-IP header on Vercel. Never trust arbitrary X-Forwarded-For locally.
export const clientSource = (request, env) =>
  env.VERCEL ? (request.headers.get('x-vercel-forwarded-for') ?? 'unknown') : 'local';
export const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
export const redirect = (location, headers = {}) => {
  const response = new Response(null, { status: 302, headers: { location } });
  for (const [name, value] of Object.entries(headers))
    for (const item of [].concat(value)) response.headers.append(name, item);
  return response;
};
export const cookie = (request, name = 'tickets_session') =>
  request.headers
    .get('cookie')
    ?.split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(name + '='))
    ?.slice(name.length + 1);
export async function rawBody(request, max = 1024 * 1024) {
  assert(
    Number(request.headers.get('content-length') ?? 0) <= max,
    413,
    'BODY_TOO_LARGE',
    'Request exceeds the size limit',
  );
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      await reader.cancel();
      throw new AppError(413, 'BODY_TOO_LARGE', 'Request exceeds the size limit');
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}
export async function body(request, schema, { allowEmpty = false } = {}) {
  // HTTP adapters can wrap an empty POST in a stream; inspect its bounded bytes.
  const bytes = allowEmpty ? await rawBody(request) : undefined;
  if (bytes?.length === 0) return validate({}, schema);
  assert(
    request.headers.get('content-type')?.startsWith('application/json'),
    415,
    'JSON_REQUIRED',
    'Use application/json',
  );
  let value;
  try {
    value = JSON.parse((bytes ?? (await rawBody(request))).toString());
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
  }
  return validate(value, schema);
}
