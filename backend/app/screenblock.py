"""The hidden transcript at the start of a vision answer.

A typed request about a screenshot goes to the vision model, which is asked to begin its reply with

    <<SCREEN>> the exact text it sees, one line per question or option <<END>>

and then answer as usual. This filter takes that block out of the stream: the user never sees it, and the app keeps it as the
screenshot's text. That text is far better than OCR, so every later question about the screenshot can go as plain text and
no second image analysis is spent. If the model ignores the format, nothing is lost: everything is passed on as the answer.
"""

OPEN = "<<SCREEN>>"
CLOSE = "<<END>>"
MAX_BLOCK = 4000  # a block longer than this is not a transcript: show it as the answer


class ScreenFilter:
    def __init__(self) -> None:
        self.state = "start"   # start: deciding | inside: collecting the block | pass: everything else is the answer
        self.buf = ""
        self.text: str | None = None  # the transcript, once the block has closed
        self.lead = False             # just after the block: drop the blank space before the answer, even across chunks

    def feed(self, chunk: str) -> str:
        """Take one piece of the model's reply; return what may be shown to the user now."""
        if self.state == "pass":
            if self.lead:
                chunk = chunk.lstrip("\r\n ")
                self.lead = bool(not chunk)
            return chunk
        self.buf += chunk
        if self.state == "start":
            head = self.buf.lstrip()
            if len(head) < len(OPEN) and OPEN.startswith(head):
                return ""  # could still become the marker: wait
            if not head.startswith(OPEN):
                return self._release()
            self.buf = head[len(OPEN):]
            self.state = "inside"
        # inside the block
        i = self.buf.find(CLOSE)
        if i >= 0:
            self.text = self.buf[:i].strip() or None
            rest = self.buf[i + len(CLOSE):].lstrip("\r\n ")
            self.buf, self.state, self.lead = "", "pass", not rest
            return rest
        if len(self.buf) > MAX_BLOCK:
            return self._release()
        return ""

    def finish(self) -> str:
        """The reply ended. Anything still held back was not a transcript: show it."""
        return self._release() if self.state != "pass" else ""

    def _release(self) -> str:
        out, self.buf, self.state = self.buf, "", "pass"
        return out


def clean_transcript(raw: str) -> str:
    """The vision model was asked only to copy the text. Drop markers or a code fence it may have wrapped around it."""
    t = (raw or "").replace(OPEN, "").replace(CLOSE, "").strip()
    if t.startswith("```"):
        t = t.split("\n", 1)[1] if "\n" in t else ""
        if t.rstrip().endswith("```"):
            t = t.rstrip()[:-3]
    return t.strip()[:6000]
