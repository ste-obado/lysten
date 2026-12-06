"""A short waiting line in front of each AI model, so people wait a few seconds instead of getting an error.

Free provider plans allow only so many requests and tokens per minute (per model). Past that the provider answers 429 and the user sees
an error. The Pacer knows those limits, lets requests through while there is room, and holds the rest in line. Paid plans go first.

It lives in memory, so it is exact for one server process. With several workers each one paces itself, so set the limits a little
below the provider's. Limits come from PACE_LIMITS (see config.py); a model with no limit is not paced.
"""
import time
from collections import deque
from dataclasses import dataclass, field
from itertools import count

PAID, FREE = 0, 1  # lower goes first


@dataclass
class _Use:
    at: float
    tokens: int


@dataclass
class Ticket:
    prio: int
    seq: int
    key: str | None = None
    use: _Use | None = None
    started: float = field(default_factory=time.monotonic)


class Pacer:
    def __init__(self, clock=time.monotonic, window: float = 60.0):
        self.clock, self.window = clock, window
        self._uses: dict[str, deque[_Use]] = {}
        self._waiting: dict[str, list[Ticket]] = {}
        self._seq = count()

    def ticket(self, prio: int) -> Ticket:
        return Ticket(prio, next(self._seq), started=self.clock())

    def _trim(self, key: str, now: float) -> deque[_Use]:
        q = self._uses.setdefault(key, deque())
        while q and now - q[0].at >= self.window:
            q.popleft()
        return q

    def try_acquire(self, key: str, tokens: int, t: Ticket, rpm: int, tpm: int) -> float | None:
        """None = you may go now (the use is recorded). Otherwise: seconds to wait before asking again."""
        now = self.clock()
        t.key = key
        line = self._waiting.setdefault(key, [])
        if t not in line:
            line.append(t)
            line.sort(key=lambda x: (x.prio, x.seq))
        q = self._trim(key, now)
        tokens = min(tokens, tpm) if tpm else tokens  # a request bigger than the whole limit would never fit: let it through alone
        wait = 0.0
        if rpm and len(q) >= rpm:
            wait = max(wait, q[len(q) - rpm].at + self.window - now)
        if tpm:
            total, uses = sum(u.tokens for u in q), list(q)
            i = 0
            while total + tokens > tpm and i < len(uses):
                total -= uses[i].tokens
                wait = max(wait, uses[i].at + self.window - now)
                i += 1
        if wait <= 0 and line[0] is not t:
            wait = 0.25  # there is room, but someone with priority (or who came first) is ahead of you
        if wait > 0:
            return max(wait, 0.05)
        line.remove(t)
        t.use = _Use(now, tokens)
        q.append(t.use)
        return None

    def settle(self, t: Ticket, actual: int) -> None:
        """Replace the estimate with what was really used, so the next person is not held back for nothing."""
        if t.use and actual > 0:
            t.use.tokens = actual

    def release(self, t: Ticket) -> None:
        """Leave the line (granted, gave up, or the request was stopped)."""
        if t.key and t in self._waiting.get(t.key, []):
            self._waiting[t.key].remove(t)

    def position(self, t: Ticket) -> int:
        line = self._waiting.get(t.key or "", [])
        return line.index(t) + 1 if t in line else 0


PACER = Pacer()
