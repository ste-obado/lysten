"""Rebuilds the four legal pages (privacy, terms, business-privacy, business-terms) from the matching drafts in docs/.

Edit the markdown (fill in every [bracket]), then run:   python website/build_legal.py
It prints how many [bracketed] placeholders are left. Do not publish until that is 0.
Each page gets a contents list built from its headings, and every heading gets an id, so links such as
terms.html#5-free-usage-and-plans work."""
import re
from pathlib import Path

here = Path(__file__).resolve().parent
MARK = '<section style="border-top:0"><article class="legal">'
LINK = re.compile(r"\[([^\]]+)\]\(([^)\s]+\.html(?:#[^)\s]*)?)\)")  # [text](page.html): links between the pages


def inline(text):
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"`(.+?)`", r"<code>\1</code>", text)
    return LINK.sub(r'<a href="\2">\1</a>', text)


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def body(md):
    out, in_list, toc = [], False, []
    for line in md.splitlines():
        if line.startswith("> "):
            continue  # drafting notes are not part of the published text
        if line.startswith("- ") and not in_list:
            out.append("<ul>")
            in_list = True
        if in_list and line.strip() == "":
            out.append("</ul>")
            in_list = False
        if line.startswith("# "):
            out.append('<h1 style="font-size:36px">' + inline(line[2:]) + "</h1>")
            out.append("@@TOC@@")
        elif line.startswith("## "):
            if in_list:
                out.append("</ul>")
                in_list = False
            title = line[3:].strip()
            toc.append((slug(title), title))
            out.append('<h2 id="' + slug(title) + '">' + inline(title) + "</h2>")
        elif line.startswith("- "):
            out.append("<li>" + inline(line[2:]) + "</li>")
        elif line.startswith("  ") and in_list and out[-1].endswith("</li>"):
            out[-1] = out[-1][:-5] + " " + inline(line.strip()) + "</li>"  # wrapped list item
        elif line.strip():
            out.append("<p>" + inline(line.strip()) + "</p>")
    if in_list:
        out.append("</ul>")
    contents = ('<nav class="toc" aria-label="Contents"><strong>Contents</strong><ul>'
                + "".join('<li><a href="#' + i + '">' + re.sub(r"\[[^\]]*\]", "", t).strip() + "</a></li>" for i, t in toc)
                + "</ul></nav>")
    return "\n".join(out).replace("@@TOC@@", contents)


total = 0
for md_name, page_name in (("privacy-policy-draft.md", "privacy.html"), ("terms-draft.md", "terms.html"),
                           ("business-privacy-policy-draft.md", "business-privacy.html"), ("business-terms-draft.md", "business-terms.html")):
    md = (here.parent / "docs" / md_name).read_text(encoding="utf-8")
    page = (here / page_name).read_text(encoding="utf-8")
    head, rest = page.split(MARK, 1)
    foot = rest.split("</article></section>", 1)[1]
    (here / page_name).write_text(head + MARK + "\n" + body(md) + "\n</article></section>" + foot, encoding="utf-8")
    published = "\n".join(l for l in md.splitlines() if not l.startswith("> "))
    left = re.findall(r"\[[^\]]+\]", LINK.sub("", published))
    print(page_name + ": " + str(len(left)) + " [bracketed] placeholders still to fill in.")
    total += len(left)
print("All filled in." if total == 0 else str(total) + " placeholders left in total. Do not publish until it is 0.")
