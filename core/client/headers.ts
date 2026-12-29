/** Headers of the web page, the same in AWS and in the local mode. `files`: where files are opened from and sent to. */
export function pageHeaders(o: { readonly files: readonly string[]; readonly signIn: readonly string[] }): Readonly<Record<string, string>> {
  const files = o.files.join(' ');
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    `img-src 'self' data: blob: ${files}`,
    `media-src 'self' blob: ${files}`,
    `frame-src 'self' blob: ${files}`,
    `connect-src 'self' ${[...o.signIn, files].join(' ')}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  return {
    'content-security-policy': csp.map((d) => d.trim()).join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'cross-origin-opener-policy': 'same-origin',
  };
}
