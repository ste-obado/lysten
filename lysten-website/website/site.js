// Fills in values from site-config.js, detects the visitor's system for the download page, and runs the contact form.
// No tracking, no cookies. The only network request is the contact form, and only if you set formEndpoint.
(function () {
  const cfg = window.LYSTEN || {};
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  // ---- support email in footers and text
  $$("[data-mailto]").forEach((el) => {
    if (cfg.supportEmail) { el.href = "mailto:" + cfg.supportEmail; el.textContent = cfg.supportEmail; } else { el.hidden = true; }
  });

  // ---- link to the Lysten for Business dashboard (set dashboardUrl in site-config.js)
  $$("[data-dashboard]").forEach((a) => {
    if (cfg.dashboardUrl) { a.href = cfg.dashboardUrl; a.rel = "noopener"; }
  });

  // ---- mark the current page in the menu
  const here = location.pathname.split("/").pop() || "index.html";
  $$("nav .links a[href]").forEach((a) => { if (a.getAttribute("href").split("#")[0] === here) a.setAttribute("aria-current", "page"); });

  // ---- download page
  if ($("#win")) {
    const repo = (cfg.githubRepo || "").trim();
    const live = repo && !/CHANGE-ME/i.test(repo);
    const base = "https://github.com/" + repo + "/releases/latest/download/";
    const files = cfg.files || {};
    [["#winDl", files.win], ["#appDl", files.appimage], ["#debDl", files.deb]].forEach(([sel, file]) => {
      const a = $(sel);
      if (!a) return;
      if (live && file) { a.href = base + file; a.removeAttribute("aria-disabled"); }
      else { a.setAttribute("aria-disabled", "true"); a.removeAttribute("href"); a.tabIndex = -1; }
    });
    if (!live) $("#unpublished").hidden = false;

    const ua = navigator.userAgent;
    const os = /Android|iPhone|iPad|iPod/i.test(ua) ? "mobile" : /Windows/i.test(ua) ? "win"
             : /Linux|X11/i.test(ua) && !/Mac/i.test(ua) ? "linux" : "other";
    if (os === "win" || os === "linux") {
      const card = $("#" + os);
      card.classList.add("rec");
      $(".badge", card).hidden = false;
      if (os === "linux") $(".os").append($("#win"));   // recommended first
    }
    if (os === "mobile") $("#mobile").hidden = false;
    if (os === "other") $("#other").hidden = false;
  }

  // ---- contact form
  const form = $("#contactForm");
  if (form) initContact(form);
  initPrivacyChoices();

  function initContact(form) {
  const status = $("#status");
  const say = (kind, text) => { status.hidden = false; status.dataset.kind = kind; status.textContent = text; status.scrollIntoView({ block: "nearest" }); };
  const topic = $("#topic");
  const applyHash = (scroll) => {   // contact.html#privacy etc. choose the topic
    const h = decodeURIComponent(location.hash.slice(1));
    if (h && $$("option", topic).some((o) => o.value === h)) {
      topic.value = h;
      topic.closest(".field").classList.remove("bad");
      if (scroll) { form.scrollIntoView({ behavior: "smooth", block: "start" }); $("#message").focus({ preventScroll: true }); }
    }
  };
  applyHash(false);
  window.addEventListener("hashchange", () => applyHash(true));

  const rules = {
    name: (v) => v.trim().length >= 2 || "Please tell us your name.",
    email: (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim()) || "Enter an email address we can reply to.",
    topic: (v) => !!v || "Choose what this is about.",
    message: (v) => v.trim().length >= 10 || "Please write at least a sentence (10 characters).",
  };
  const validate = () => {
    let first = null;
    Object.keys(rules).forEach((id) => {
      const el = $("#" + id), box = el.closest(".field"), res = rules[id](el.value);
      box.classList.toggle("bad", res !== true);
      $(".err", box).textContent = res === true ? "" : res;
      if (res !== true && !first) first = el;
    });
    const agree = $("#agree"), abox = agree.closest(".check");
    abox.classList.toggle("bad", !agree.checked);
    if (!agree.checked && !first) first = agree;
    if (first) first.focus();
    return !first;
  };
  ["name", "email", "topic", "message"].forEach((id) => $("#" + id).addEventListener("input", () => {
    const el = $("#" + id), box = el.closest(".field");
    if (box.classList.contains("bad") && rules[id](el.value) === true) { box.classList.remove("bad"); $(".err", box).textContent = ""; }
  }));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    status.hidden = true;
    if ($("#website").value) return;                         // hidden field: only bots fill it
    if (!validate()) return;
    const data = {
      name: $("#name").value.trim(), email: $("#email").value.trim(),
      topic: $("#topic").selectedOptions[0].textContent, message: $("#message").value.trim(),
      page: "contact", agreed_to_privacy_policy: true,
    };
    const btn = $("#send");
    if (cfg.formEndpoint) {
      btn.disabled = true; const old = btn.textContent; btn.textContent = "Sending...";
      try {
        const r = await fetch(cfg.formEndpoint, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(data) });
        if (!r.ok) throw new Error(String(r.status));
        form.reset();
        say("ok", "Thank you. Your message was sent and we will reply to " + data.email + ".");
      } catch (err) {
        say("error", "The message could not be sent." + (cfg.supportEmail ? " Please email " + cfg.supportEmail + " instead." : " Please try again later."));
      } finally { btn.disabled = false; btn.textContent = old; }
    } else if (cfg.supportEmail) {
      const body = data.message + "\n\n" + data.name + " <" + data.email + ">";
      location.href = "mailto:" + cfg.supportEmail + "?subject=" + encodeURIComponent("Lysten: " + data.topic) + "&body=" + encodeURIComponent(body);
      say("ok", "Your email app should open with the message ready. Press send there to finish. Nothing has been sent yet.");
    } else {
      say("error", "The contact form is not switched on yet. Please check back soon.");
    }
  });

  }

  // ---- privacy choices (stored in localStorage; no tracking cookies or trackers are installed)
  function initPrivacyChoices() {
  const banner = $("#cookieBanner"), backdrop = $("#cookieBackdrop");
  const consentKey = "lysten_site_privacy_preferences_v1";
  const readConsent = () => { try { return JSON.parse(localStorage.getItem(consentKey) || "null"); } catch (_) { return null; } };
  const showBanner = () => { if (banner && !readConsent()) banner.hidden = false; };
  const saveConsent = (analytics, marketing) => {
    const value = { essential: true, analytics: !!analytics, marketing: !!marketing, savedAt: new Date().toISOString() };
    localStorage.setItem(consentKey, JSON.stringify(value));
    if (banner) banner.hidden = true;
    if (backdrop) backdrop.hidden = true;
  };
  if (banner && backdrop) {
    showBanner();
    $("#cookieAccept").addEventListener("click", () => saveConsent(true, true));
    $("#cookieReject").addEventListener("click", () => saveConsent(false, false));
    const openPreferences = () => {
      const current = readConsent() || {};
      $("#analyticsConsent").checked = !!current.analytics;
      $("#marketingConsent").checked = !!current.marketing;
      backdrop.hidden = false;
      $("#cookieClose").focus();
    };
    $("#cookieManage").addEventListener("click", openPreferences);
    $("#cookieSave").addEventListener("click", () => saveConsent($("#analyticsConsent").checked, $("#marketingConsent").checked));
    $("#cookieClose").addEventListener("click", () => { backdrop.hidden = true; });
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) backdrop.hidden = true; });
    $$("[data-cookie-settings]").forEach((el) => el.addEventListener("click", (e) => { e.preventDefault(); openPreferences(); }));
  }
  }
})();
