import { expect, it } from 'vitest';
import { INTERFACE_POLICY, approvalPage, expiredPage, pagePolicy, sheetOf } from '../apps/daemon/src/pages.js';

const rules = (policy: string) => Object.fromEntries(policy.split('; ').map((rule) => [rule.split(' ')[0]!, rule.split(' ').slice(1).join(' ')]));
it('lets only the page that draws diagrams write styles, and that page load nothing, ask nothing and be framed by nobody else', () => {
  for (const url of ['/', '/?room=1', '/shared', '/diagram', '/assets/diagram.html', '/?next=/diagram.html']) expect(pagePolicy(url)).toBe(INTERFACE_POLICY);
  expect(INTERFACE_POLICY).not.toContain('unsafe');
  expect(pagePolicy('/diagram.html?v=1')).toBe(pagePolicy('/diagram.html'));
  // No connect-src and no frame-src, so both fall back to 'none'.
  expect(rules(pagePolicy('/diagram.html'))).toEqual({ 'default-src': "'none'", 'script-src': "'self'", 'style-src': "'unsafe-inline'", 'font-src': 'data:', 'img-src': 'data:', 'frame-ancestors': "'self'",
    'base-uri': "'none'", 'form-action': "'none'" });
});
it('asks a person to connect their agent on a page that runs no script, takes the interface\'s own style sheet and shows a room name as text', () => {
  const sheet = sheetOf('<script type="module" crossorigin src="/assets/index-a1.js"></script><link rel="stylesheet" crossorigin href="/assets/index-b2.css">');
  const { html, policy } = approvalPage('<script>alert("x")</script> & co', 'request-1', 'csrf"1', 'http://127.0.0.1:50181/oauth/callback', sheet);
  expect(html).not.toContain('<script');
  expect(html).toContain('<dd>&#60;script&#62;alert(&#34;x&#34;)&#60;/script&#62; &#38; co</dd>');
  expect(html).toContain('name="csrf" value="csrf&#34;1"');
  expect(html).toContain('<link rel="stylesheet" href="/assets/index-b2.css">');
  expect(html).not.toMatch(/<style|style=/);
  expect(rules(policy)).toEqual({ 'default-src': "'none'", 'style-src': "'self'", 'font-src': "'self'", 'img-src': "'self' data:", 'frame-ancestors': "'none'", 'base-uri': "'none'",
    'form-action': "'self' http://127.0.0.1:50181/oauth/callback" });
  // Without the interface's files the form still works, unstyled.
  expect(sheetOf('<title>Converoom</title>')).toBeUndefined();
  expect(approvalPage('Room', 'request-1', 'csrf', 'http://127.0.0.1:50181/oauth/callback').html).not.toContain('<link');
  // An approval that is over says how to get a new one, and has nothing left to send.
  const over = expiredPage(sheet);
  expect(over.html).toContain('<h1>This page has expired</h1>');
  expect(over.html).not.toMatch(/<form|<script|<style|style=/);
  expect(rules(over.policy)).toMatchObject({ 'default-src': "'none'", 'form-action': "'none'", 'frame-ancestors': "'none'" });
});
