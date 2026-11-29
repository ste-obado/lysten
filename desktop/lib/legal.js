// Where the Privacy Policy and Terms links in the app open. Pure function, so it can be tested without Electron.
// siteUrl comes from config.json. Only https is allowed (http only for localhost, for testing). Anything else returns ''.
function legalUrl(siteUrl, page) {
  try {
    const base = new URL(String(siteUrl || ''));
    const local = ['localhost', '127.0.0.1'].includes(base.hostname);
    if (!(base.protocol === 'https:' || (base.protocol === 'http:' && local))) return '';
    base.pathname = base.pathname.replace(/\/?$/, '/') + (page === 'terms' ? 'terms.html' : 'privacy.html');
    base.search = ''; base.hash = ''; base.username = ''; base.password = '';
    return base.href;
  } catch { return ''; }
}
module.exports = { legalUrl };
