"""Keeps run_eval.py inside the free per-minute limits (CLAUDE.md, measured 21 Dec 2026):

- Voyage, card-less key: 3 embeddings a minute, so chat requests are spaced
  by at least `chat_interval` seconds (every request counts, retries too).
- Groq gpt-oss-120b free tier: 8,000 tokens a minute, shared by the app's
  answers and the judge. A tool answer takes about 5.5K tokens, so before each
  call the pacer waits until the last 60 s of use plus an estimate of the next
  call fits under the limit.
"""

from __future__ import annotations

import time
from collections import deque
from typing import Callable

WINDOW_S = 60.0


class Pacer:
    def __init__(
        self,
        chat_interval: float,
        tokens_per_min: int,
        *,
        headroom: float = 0.9,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.chat_interval = chat_interval
        self.budget = tokens_per_min * headroom
        self.clock = clock
        self.sleep = sleep
        self.last_chat: float | None = None
        self.used: deque[tuple[float, int]] = deque()
        self.waited_s = 0.0

    def _window(self, now: float) -> int:
        while self.used and now - self.used[0][0] >= WINDOW_S:
            self.used.popleft()
        return sum(n for _, n in self.used)

    def _wait_for_tokens(self, estimate: int) -> None:
        while True:
            now = self.clock()
            if not self.used or self._window(now) + estimate <= self.budget:
                return
            # Sleep until the oldest use leaves the window.
            self._sleep(WINDOW_S - (now - self.used[0][0]) + 0.1)

    def _sleep(self, seconds: float) -> None:
        if seconds > 0:
            self.waited_s += seconds
            self.sleep(seconds)

    def before_chat(self, estimate_tokens: int) -> None:
        if self.last_chat is not None:
            self._sleep(self.chat_interval - (self.clock() - self.last_chat))
        self._wait_for_tokens(estimate_tokens)
        self.last_chat = self.clock()

    def before_judge(self, estimate_tokens: int = 1_300) -> None:
        self._wait_for_tokens(estimate_tokens)

    def add_tokens(self, n: int | None) -> None:
        if n:
            self.used.append((self.clock(), int(n)))
