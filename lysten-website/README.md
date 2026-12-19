# Lysten website (desktop app)

Static files: upload the `website/` folder to any web host (GitHub Pages, Netlify, Cloudflare Pages...).

## Before you publish
1. Edit `website/site-config.js` (the only file you edit):
   - `githubRepo`: "owner/name". Attach the installers to a GitHub release with exactly these names:
     `Lysten-Setup.exe`, `Lysten.AppImage`, `lysten_amd64.deb`. Until it is set, the download buttons are switched off.
   - `supportEmail`: an address someone reads.
   - `formEndpoint`: a form service URL (for example Formspree) so the contact form sends from the page.
     Empty = the form opens the visitor's email app instead (needs `supportEmail`).
2. The legal drafts have been completed with conservative wording and the generated pages contain no bracketed placeholders. Review all operational statements against the production backend and have both documents checked by a lawyer before launch.
3. The plan table on `index.html` copies the numbers in `backend/app/limits.py`. Change both together.

## Pages
`index.html` home, plans, FAQ - `download.html` installers (detects Windows/Linux) - `contact.html` form -
`privacy.html`, `terms.html` (built from `docs/`).


## Pre-deployment preparation added

- Added a cookie/privacy choice banner and a preferences panel to each public website page.
- Preferences are saved in browser local storage. The site currently does not load analytics or marketing trackers; choosing those categories does not activate a tracker.
- Added a footer link so visitors can reopen their privacy preferences.
- Updated the privacy-policy source draft with an explanation of website local storage.

## Still required before public launch

1. Set `supportEmail` in `website/site-config.js` to a real inbox you control. The requested `support@lysten` is not a complete routable email address, and a `lysten.pages.dev` address does not provide a mailbox. Until a real inbox is configured, the website contact form remains inactive.
2. Configure `formEndpoint` if you want the contact form to submit directly to a form service. If it is blank, the form opens the visitor's email application using `supportEmail`.
3. Verify the legal statements against the actual backend/app/providers and implement the stated retention and deletion practices. The pages currently have no bracketed placeholders, but they still need operational and legal review before publication.
4. Configure and test the download release links in `website/site-config.js`.
5. Test the website on desktop and mobile, including contact form, downloads, privacy links and consent preferences.

The cookie panel is a preference interface, not a legal compliance certification. Have the final privacy and terms documents reviewed for the jurisdictions where you offer Lysten.

## Site structure (updated)
`index.html` products hub - `lysten.html` desktop app (the old home page) - `business.html` Lysten for Business -
`download.html`, `contact.html` - legal pages built from `docs/`: `privacy.html`, `terms.html`, `business-privacy.html`, `business-terms.html`
(`python website/build_legal.py` rebuilds all four). Set `dashboardUrl` in `site-config.js` so the Business buttons open your dashboard.
The business plan table mirrors `app/security/plans.py`. The cookie banner now runs on every page (before, it only started on the contact page).
