"""Offline regression tests; real audio containers, fake inference, no weights or gateway."""
import base64
import threading
import io
import sys
import unittest
import warnings
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import parakeet_worker as worker


class Adapters(unittest.IsolatedAsyncioTestCase):
    async def test_nemotron_offline_batch(self):
        state = worker.WorkerState(worker.NEMOTRON_MODEL, 'test', 1)
        model = Mock(spec=['generate'])
        model.generate.return_value = SimpleNamespace(text='  local speech  ')
        load = Mock(return_value=model)
        with patch.dict(sys.modules, {'mlx_audio.stt': SimpleNamespace(load=load)}):
            state.load_model_sync()
        load.assert_called_once_with(worker.NEMOTRON_MODEL, strict=True)
        app = web.Application()
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', web.NotAppKeyWarning)
            app['state'] = state
        app.router.add_post('/transcribe', worker.handle_transcribe)
        app.router.add_get('/realtime', worker.handle_realtime)
        pcm = np.full(16000, 7000, dtype='<i2').tobytes()
        headers = {'Authorization': 'Bearer test'}
        async with TestClient(TestServer(app)) as client:
            wav = io.BytesIO()
            with wave.open(wav, 'wb') as stream:
                stream.setparams((1, 2, 16000, 0, 'NONE', ''))
                stream.writeframes(pcm)
            result = await client.post('/transcribe', data=wav.getvalue(), headers={**headers, 'X-Audio-Filename': 'clip.wav'})
            self.assertEqual((await result.json())['text'], 'local speech')
        self.assertEqual(model.generate.call_count, 1)
        state.model_executor.shutdown()

    async def test_native_websocket_both_checkpoints(self):
        for model_id in worker.NEMOTRON_IDS:
            with self.subTest(model=model_id):
                await self.check_stream(model_id)

    async def check_stream(self, model_id):
        sessions = []
        threads = set()
        class Session:
            done = closed = False
            def __init__(self):
                self.audio = []
                self.pending = []
                self.flushes = 0
                self.close_calls = 0
            def feed(self, samples):
                assert not self.closed
                self.audio.append(samples.copy())
                # The first sample of each speech run encodes a fake word.
                for v in samples[samples > .1]:
                    self.pending.append(' hello' if v < .4 else ' world')
            def step(self, **kwargs):
                threads.add(threading.get_ident())
                out, self.pending = self.pending, []
                if self.closed:
                    self.flushes += 1
                    if self.flushes == 1:
                        return []  # empty delta != done
                    self.done = True
                    if any(part.any() for part in self.audio):
                        out.append(' tail')
                return out
            def close(self):
                self.close_calls += 1
                self.closed = True

        def create(*, transcription_delay_ms):
            self.assertEqual(transcription_delay_ms, 160 if model_id == worker.NEMOTRON_MODEL else 80)
            threads.add(threading.get_ident())
            sessions.append(Session())
            return sessions[-1]

        state = worker.WorkerState(model_id, 'test', 2)
        state.model = SimpleNamespace(create_streaming_session=create)
        app = web.Application()
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', web.NotAppKeyWarning)
            app['state'] = state
        app.router.add_get('/realtime', worker.handle_realtime)
        self.addCleanup(state.model_executor.shutdown)
        async with TestClient(TestServer(app)) as client:
            limits = await client.ws_connect('/realtime', headers={'Authorization': 'Bearer test'})
            await limits.receive_json(timeout=5)
            await limits.send_json({'type': 'input_audio_chunk', 'encoding': 'g711_ulaw',
                                    'audio': base64.b64encode(bytes(65000)).decode()})
            self.assertIn('backlog exceeded', (await limits.receive_json(timeout=5))['error'])
            await limits.close()
            async def connect():
                ws = await client.ws_connect('/realtime', headers={'Authorization': 'Bearer test'})
                self.assertEqual((await ws.receive_json(timeout=5))['model'], model_id)
                return ws
            async def send(ws, values, commit=False):
                await ws.send_json({'message_type': 'input_audio_chunk', 'encoding': 'pcm16',
                                    'sample_rate': 16000, 'audio_base_64': base64.b64encode(values.tobytes()).decode(),
                                    'commit': commit})
            async def event(ws, kind, text, reason=None):
                got = await ws.receive_json(timeout=5)
                self.assertEqual(got['message_type'], kind)
                self.assertEqual(got['text'].strip(), text)
                self.assertEqual(got.get('reason'), reason)
            ws, other = await connect(), await connect()
            extra = await client.ws_connect('/realtime', headers={'Authorization': 'Bearer test'})
            self.assertIn('limit reached', (await extra.receive_json(timeout=5))['error'])
            await extra.close()
            first = np.zeros(641, dtype='<i2'); first[5] = 10000
            second = np.zeros(337, dtype='<i2'); second[1] = 20000
            await send(ws, first)
            await event(ws, 'partial_transcript', 'hello')
            await send(other, second, True)  # immediate stop before any partial
            await event(other, 'committed_transcript', 'world tail', 'commit')
            await send(ws, second)
            await event(ws, 'partial_transcript', 'hello world')
            silence = np.zeros(12403, dtype='<i2')
            # Both boundaries may be queued before the client sees the pause.
            await send(ws, silence)
            await send(ws, first, True)
            await event(ws, 'committed_transcript', 'hello world tail', 'pause')
            await event(ws, 'committed_transcript', 'hello tail', 'commit')
            await ws.send_json({'type': 'commit'})
            await event(ws, 'committed_transcript', '', 'commit')
            await ws.close(); await other.close()
        self.assertEqual([s.close_calls for s in sessions], [1, 1, 1])
        # Exact original PCM, then at most 400 ms of synthetic silence at
        # an abrupt Stop. A real pause already supplies its acoustic boundary.
        other_audio = np.concatenate(sessions[1].audio)
        np.testing.assert_array_equal(other_audio[:len(second)], second / 32768)
        self.assertTrue(0 < len(other_audio) - len(second) <= 6400)
        self.assertFalse(other_audio[len(second):].any())
        all_audio = np.concatenate([*sessions[0].audio, *sessions[2].audio])
        original = np.concatenate([first, second, silence, first])
        np.testing.assert_array_equal(all_audio[:len(original)], original / 32768)
        self.assertTrue(0 < len(all_audio) - len(original) <= 6400)
        self.assertFalse(all_audio[len(original):].any())
        self.assertEqual(len(threads), 1)
        self.assertNotIn(threading.get_ident(), threads)

    def test_native_wire_limits_and_mulaw(self):
        import json
        raw = bytes(range(256))
        data = json.dumps({'type': 'input_audio_chunk', 'audio': base64.b64encode(raw).decode()})
        samples, commit = worker._native_packet(data)
        self.assertFalse(commit)
        np.testing.assert_array_equal(samples, worker.decode_ulaw_to_float32_16k(raw))
        with self.assertRaisesRegex(ValueError, '8/16 kHz'):
            worker._native_packet(data[:-1] + ', "sample_rate": 1}')

    def test_continuous_speech_caps_partial_without_resetting_decoder(self):
        class Session:
            done = False
            closes = 0
            samples = 0
            def feed(self, values):
                self.samples += len(values)
                self.silent = not np.any(values)
            def step(self, **kwargs): return [] if self.done or self.silent else [' test' * 64]
            def close(self): self.closes += 1; self.done = True
        session = Session()
        model = Mock()
        model.create_streaming_session.return_value = session
        live = worker.NemotronLive(model, 80)
        words = []
        for _ in range(40):
            for e in live.process(np.full(1280, .2, dtype=np.float32), False):
                if e['message_type'] == 'partial_transcript':
                    self.assertLessEqual(len(e['text']), 2048)
                else:
                    self.assertEqual(e['reason'], 'length')
                    words += e['text'].split()
        final, = live.process(np.empty(0, dtype=np.float32), True)
        words += final['text'].split()
        self.assertEqual(words, ['test'] * (64 * 40))
        self.assertEqual(session.samples, 40 * 1280 + 6400)
        self.assertEqual(session.closes, 1)
        model.create_streaming_session.assert_called_once_with(transcription_delay_ms=80)

    def test_existing_backends(self):
        for backend, module, method in [('mlx', 'parakeet_mlx', 'transcribe'), ('onnx-cpu', 'onnx_asr', 'recognize')]:
            model = Mock(spec=[method])
            getattr(model, method).return_value = SimpleNamespace(text=' existing ')
            loader = Mock(return_value=model)
            with patch.dict(sys.modules, {module: SimpleNamespace(load_model=loader, from_pretrained=loader),
                                          'onnxruntime': SimpleNamespace(get_available_providers=lambda: [])}):
                state = worker.WorkerState('parakeet-v3', 'test', 1, backend)
                state.load_model_sync()
                self.assertEqual(state.transcribe_file_sync(Path('clip.wav')), 'existing')
                self.assertEqual(state.transcribe_samples_sync(np.zeros(16000)), 'existing')
            loader.assert_called_once()

    def test_long_vad_cap_and_platform_guard(self):
        split = worker._detect_vad_split(np.full(16000 * 26, .1, dtype=np.float32))
        self.assertTrue(16000 * 22 <= split <= 16000 * 26)
        with self.assertRaisesRegex(RuntimeError, 'Apple Silicon'):
            worker.WorkerState(worker.NEMOTRON_MODEL, 'test', 1, 'onnx-cpu').load_model_sync()


if __name__ == '__main__':
    unittest.main()
