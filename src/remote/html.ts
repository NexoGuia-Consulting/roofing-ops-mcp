/** Minimal HTML pages for the sign-in flows, with a strict CSP. */

export const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function page(title: string, body: string, status = 200, headers = new Headers(), formAction = "'self'"): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action ${formAction}`);
  headers.set("X-Frame-Options", "DENY");
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem;border-radius:6px;border:1px solid #888;cursor:pointer}
.primary{background:#1a1a1a;color:#fff}.warn{background:#fff4d6;padding:.5rem .75rem;border-radius:6px}</style>
<h1>${escape(title)}</h1>${body}</html>`,
    { status, headers },
  );
}
