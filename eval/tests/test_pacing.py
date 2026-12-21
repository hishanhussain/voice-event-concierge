from pacing import Pacer


class FakeClock:
    def __init__(self):
        self.t = 1000.0
        self.slept = []

    def now(self):
        return self.t

    def sleep(self, s):
        self.slept.append(round(s, 1))
        self.t += s


def make(interval=21, tpm=8000):
    c = FakeClock()
    return Pacer(interval, tpm, clock=c.now, sleep=c.sleep), c


def test_spaces_chat_requests_by_interval():
    p, c = make()
    p.before_chat(100)
    c.t += 5
    p.before_chat(100)
    assert c.slept == [16.0]


def test_waits_for_token_window_to_clear():
    p, c = make(interval=0)
    p.before_chat(6000)
    p.add_tokens(5500)
    c.t += 10
    p.before_judge(1300)  # 5500 + 1300 <= 7200: no wait
    p.add_tokens(1200)
    assert c.slept == []
    c.t += 5
    p.before_chat(6000)  # 6700 + 6000 > 7200: wait until the 5500 leaves the window
    assert c.slept == [45.1]  # 60 s after the first use
    assert p._window(c.t) == 1200  # 1200 + 6000 fits under 7200


def test_first_call_never_waits():
    p, c = make()
    p.before_chat(50_000)
    assert c.slept == []
