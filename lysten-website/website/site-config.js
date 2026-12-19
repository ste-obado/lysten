// site-config.js - the only file you edit on the website. All values are public.
window.LYSTEN = {
  // Your GitHub repository, as "owner/name". The installers must be attached to a release with these exact file names:
  //   Lysten-Setup.exe   Lysten.AppImage   lysten_amd64.deb
  // File names stay the same on every release, so the links never need updating. Empty or "CHANGE-ME/CHANGE-ME"
  // = the download buttons are switched off and the page says the download is not published yet.
  githubRepo: "CHANGE-ME/CHANGE-ME",
  files: { win: "Lysten-Setup.exe", appimage: "Lysten.AppImage", deb: "lysten_amd64.deb" },

  // Where the Lysten for Business dashboard is hosted. The website has no login of its own: every
  // "Log in" / "Get started" button sends people straight to the dashboard's sign-in page.
  // For local testing run the dashboard (npm run dev) and keep this. For production use e.g. "https://app.yourdomain.com".
  dashboardUrl: "http://localhost:5174",

  // A support address someone reads. Used for the footer, the privacy pages and as the form's fallback.
  supportEmail: "", // Pending: "support@lysten" is not a complete, routable email address yet.

  // Contact form delivery. Paste a form-service endpoint (for example a Formspree URL such as
  // "https://formspree.io/f/xxxxxxxx") and the form is sent from the page. Leave empty to open the visitor's
  // email app with the message filled in (needs supportEmail). The privacy policy says which one you use.
  formEndpoint: "https://formspree.io/f/mwlbkrrj"
};
