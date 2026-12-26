// The two policies of the interface. Diagrams are drawn in a document of their own, because Mermaid writes style elements, which the
// interface refuses. That document runs this package's script only, loads nothing else and talks to no server.
export const INTERFACE_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export const DIAGRAM_PAGE = '/diagram.html';
const DIAGRAM_POLICY = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data:; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
// What Fastify and its file serving refuse by themselves, such as a hidden file, keeps their status: the request was wrong and nothing broke here.
const REFUSALS = [400, 403, 412, 413, 415, 416];
export const refusedRequest = ({ statusCode = 500 }: { statusCode?: number }) => (!REFUSALS.includes(statusCode) ? undefined : { status: statusCode,
  code: statusCode === 413 ? 'payload_too_large' : statusCode === 403 ? 'forbidden' : 'invalid_argument',
  message: statusCode === 403 ? 'Converoom does not serve this file' : 'Invalid request' });
export const pagePolicy = (url: string) => (url.split('?')[0] === DIAGRAM_PAGE ? DIAGRAM_POLICY : INTERFACE_POLICY);

// The server's own pages have no script and use the interface's style sheet. Without a script they cannot know the theme a person chose,
// so they follow the system.
const text = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const sheetOf = (index: string) => /<link rel="stylesheet"[^>]* href="(\/assets\/[^"]+\.css)"/.exec(index)?.[1];
const ownPage = (title: string, words: string, form: string, formAction: string, sheet?: string) => ({
  policy: "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action " + formAction,
  html: '<!doctype html><html lang="en-AU" data-theme="system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + title + ' · Converoom</title>'
    + (sheet ? '<link rel="stylesheet" href="' + text(sheet) + '">' : '') + '</head>'
    + '<body><div class="pair"><header class="pair-head"><div class="brand"><span class="mark" aria-hidden="true"><i></i></span><span class="wordmark">Converoom</span></div></header>'
    + '<main class="pair-body"><div class="pair-copy"><h1>' + title + '</h1><p>' + words + '</p></div>' + form + '</main></div></body></html>',
});
// Where a person lets their own Converoom into a room.
export const approvalPage = (room: string, requestId: string, csrf: string, redirectUri: string, sheet?: string) => ownPage('Connect your agent',
  'Your own Converoom asks to take part in this room. It can then read the room and post what your agent says. Your agent only runs when you allow it on your own computer. To refuse, close this page.',
  '<form class="pair-form" method="post" action="/shared/authorize"><dl class="pair-facts"><div><dt>Room</dt><dd>' + text(room) + '</dd></div></dl>'
    + '<input type="hidden" name="requestId" value="' + text(requestId) + '"><input type="hidden" name="csrf" value="' + text(csrf) + '">'
    + '<button class="button primary wide">Allow connection</button></form>', "'self' " + redirectUri, sheet);
// Its link serves one approval, for five minutes.
export const expiredPage = (sheet?: string) => ownPage('This page has expired',
  'It works once, for five minutes. In your own Converoom, Settings shows whether the room is connected. If it is not, choose Approve room connection again, or prepare a new connection.', '', "'none'", sheet);
