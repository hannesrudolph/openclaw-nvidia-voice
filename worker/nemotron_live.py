"""Per-socket adapter for mlx-audio 0.6.9's cooperative Nemotron session."""

import numpy as np

RATE = 16000
FRAME = 320  # 20 ms RMS windows, independent of transport packet boundaries
BATCH = 8 * 1280  # coalesce only audio already available, never wait for a batch
MAX_PENDING = 8 * RATE


class NemotronLive:
    def __init__(self, model, delay_ms):
        self.model = model
        self.delay_ms = delay_ms
        self.session = None
        self.text = ''
        self.vad_tail = np.empty(0, dtype=np.float32)
        self.speech = False
        self.quiet = 0

    def _feed(self, samples):
        if not samples.size:
            return
        if self.session is None:
            self.session = self.model.create_streaming_session(transcription_delay_ms=self.delay_ms)
        # 3.5 ingests one native 80 ms chunk per step; Unified can batch 16.
        # One 3.5 step must budget blanks as well as visible tokens. Bound each
        # feed so a quiet/empty delta never gets mistaken for an empty queue.
        stride = 1280 if self.delay_ms == 80 else BATCH
        for pos in range(0, len(samples), stride):
            self.session.feed(samples[pos:pos + stride])
            self.text += ''.join(self.session.step(max_decode_tokens=64))

    def _finish(self, reason):
        if self.session is not None:
            # An abrupt mic stop supplies no acoustic right boundary. Even after
            # close() drains the encoder, a final syllable may remain unfinished.
            if reason == 'commit' and self.speech and self.quiet < 6400:
                self._feed(np.zeros(6400 - self.quiet, dtype=np.float32))
            self.session.close()
            while not self.session.done:
                self.text += ''.join(self.session.step(max_decode_tokens=64))
            self.session = None
        event = {'message_type': 'committed_transcript', 'text': self.text.strip(), 'reason': reason}
        self.text = ''
        self.speech = False
        self.quiet = 0
        return event

    def process(self, samples, commit):
        """Called in wire order on the model executor. Retain <20ms of PCM."""
        events = []
        before = self.text
        if self.vad_tail.size:
            samples = np.concatenate((self.vad_tail, samples))
        end = len(samples) - len(samples) % FRAME
        self.vad_tail = samples[end:].copy()
        start = 0
        if end:
            frames = samples[:end].reshape(-1, FRAME)
            loudness = np.mean(frames * frames, axis=1)
            for i, energy in enumerate(loudness):
                if energy >= .012 ** 2:
                    self.speech = True
                    self.quiet = 0
                elif self.speech:
                    self.quiet += FRAME
                    if self.quiet >= RATE * .75:
                        split = (i + 1) * FRAME
                        self._feed(samples[start:split])
                        event = self._finish('pause')
                        if event['text']:
                            events.append(event)
                        start = split
                        before = ''
        self._feed(samples[start:end])
        if commit:
            self._feed(self.vad_tail)
            self.vad_tail = np.empty(0, dtype=np.float32)
            events.append(self._finish('commit'))  # acknowledge even a silent stop
        elif self.text and self.text != before:
            # Bound cumulative partials during uninterrupted dictation, without
            # cutting audio mid-word or resetting the model's decoder context.
            if len(self.text) > 2048:
                at = self.text.rfind(' ', 0, 2048)
                at = at if at > 0 else 2048
                events.append({'message_type': 'committed_transcript', 'text': self.text[:at], 'reason': 'length'})
                self.text = self.text[at:].lstrip()
            if self.text:
                events.append({'message_type': 'partial_transcript', 'text': self.text})
        return events
