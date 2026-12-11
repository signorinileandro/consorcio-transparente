// Cloudflare Pages Function: the /koios proxy of the published page, the same
// one vite.config.ts gives in development. Koios answers without CORS headers,
// so the page calls this same-origin path instead. KOIOS_API_KEY (optional, a
// Pages secret) is added here and never reaches the page.

type Env = { KOIOS_API_KEY?: string; KOIOS_HOST?: string };

export const onRequest = async (context: {
  request: Request;
  env: Env;
  params: { path?: string | string[] };
}): Promise<Response> => {
  const { request, env, params } = context;
  if (!["GET", "HEAD", "POST", "OPTIONS"].includes(request.method)) {
    return new Response("Method not allowed", { status: 405 });
  }
  const path = Array.isArray(params.path) ? params.path.join("/") : (params.path ?? "");
  const url = new URL(request.url);
  const target = `https://${env.KOIOS_HOST || "preprod.koios.rest"}/api/v1/${path}${url.search}`;

  const headers = new Headers();
  for (const name of ["content-type", "accept", "prefer"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (env.KOIOS_API_KEY) headers.set("authorization", `Bearer ${env.KOIOS_API_KEY}`);

  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
  });
  const out = new Headers();
  for (const name of ["content-type", "content-range"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
};
