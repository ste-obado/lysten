# Lysten website (desktop app)

Static files: upload the `website/` folder to any web host (GitHub Pages, Netlify, Cloudflare Pages...).

## Before you publish
1. Edit `website/site-config.js` (the only file you edit):
   - `githubRepo`: "owner/name". Attach the installers to a GitHub release with exactly these names:
     `Lysten-Setup.exe`, `Lysten.AppImage`, `lysten_amd64.deb`. Until it is set, the download buttons are switched off.
   - `supportEmail`: an address someone reads.
   - `formEndpoint`: a form service URL (for example Formspree) so the contact form sends from the page.
     Empty = the form opens the visitor's email app instead (needs `supportEmail`).
2. Fill in every `[bracket]` in `docs/privacy-policy-draft.md` and `docs/terms-draft.md`, then run
   `python website/build_legal.py`. It rebuilds `privacy.html` and `terms.html` and prints how many placeholders are left.
   Do not publish until that is 0, and have both documents checked by a lawyer.
3. The plan table on `index.html` copies the numbers in `backend/app/limits.py`. Change both together.

## Pages
`index.html` home, plans, FAQ - `download.html` installers (detects Windows/Linux) - `contact.html` form -
`privacy.html`, `terms.html` (built from `docs/`).
