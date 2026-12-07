"""Offline regression tests; real audio containers, fake inference, no weights or gateway."""
import asyncio
import base64
import io
import sys
import threading
import unittest
import warnings
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import numpy as np
from aiohttp import WSServerHandshakeError, web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import parakeet_worker as worker


class Adapters(unittest.IsolatedAsyncioTestCase):
    async def test_nemotron_batch_and_segmented_realtime(self):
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
            ws = await client.ws_connect('/realtime', headers=headers)
            self.assertEqual((await ws.receive_json(timeout=5))['model'], worker.NEMOTRON_MODEL)

            async def send(data, commit=False):
                await ws.send_json({'message_type': 'input_audio_chunk', 'encoding': 'pcm16',
                                    'sample_rate': 16000, 'audio_base_64': base64.b64encode(data).decode(),
                                    'commit': commit})
                return await ws.receive_json(timeout=5)

            self.assertEqual(await send(pcm), {'message_type': 'partial_transcript', 'text': 'local speech'})
            # Append silence to trigger a mid-session VAD commit.
            final = {'message_type': 'committed_transcript', 'text': 'local speech'}
            self.assertEqual(await send(bytes(32000)), {**final, 'reason': 'segment'})
            self.assertEqual(await send(pcm, True), {**final, 'reason': 'stop'})
            self.assertEqual(await send(bytes(2000), True), {**final, 'reason': 'stop', 'text': ''})
            await ws.close()
        self.assertEqual(model.generate.call_count, 4)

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


class Budgets(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.limits = worker.AudioLimits(batch_bytes=8, frame_samples=4, pending_samples=8, realtime_sessions=1)
        self.state = worker.WorkerState('test', '', 1, limits=self.limits)
        self.state.model = object()

    def request(self, *chunks, length=None):
        return SimpleNamespace(app={'state': self.state}, headers={}, content_length=length,
                               content=SimpleNamespace(read=AsyncMock(side_effect=[*chunks, b''])))

    async def test_batch_admission_before_read_and_release(self):
        started, release = asyncio.Event(), asyncio.Event()
        first = self.request()
        async def paused_read(n):
            started.set()
            await release.wait()
            return b''
        first.content.read.side_effect = paused_read
        upload = asyncio.create_task(worker.handle_transcribe(first))
        await started.wait()
        second = self.request(b'pcm')
        try:
            self.assertEqual((await worker.handle_transcribe(second)).status, 429)
            second.content.read.assert_not_awaited()
        finally:
            release.set()
        self.assertEqual((await upload).status, 400)
        self.assertEqual((self.state.batch_slots, self.state.queued_jobs), (0, 0))

    async def test_batch_boundaries_and_failure_release(self):
        over = self.request(length=9)
        self.assertEqual((await worker.handle_transcribe(over)).status, 413)
        over.content.read.assert_not_awaited()
        unknown = self.request(b'12345678', b'9')
        self.assertEqual((await worker.handle_transcribe(unknown)).status, 413)
        self.assertEqual(unknown.content.read.await_args.args, (1,))
        def infer(state, path):
            self.assertEqual(path.read_bytes(), b'12345678')
            self.assertEqual((state.batch_slots, state.queued_jobs, state.active_jobs), (1, 0, 1))
            return 'ok'
        with patch.object(worker, '_run_batch_transcribe', infer):
            self.assertEqual((await worker.handle_transcribe(self.request(b'12345678'))).status, 200)
        with patch.object(worker, '_run_batch_transcribe', side_effect=RuntimeError('model failed')):
            self.assertEqual((await worker.handle_transcribe(self.request(b'a'))).status, 500)
        self.assertEqual((self.state.batch_slots, self.state.queued_jobs, self.state.active_jobs), (0, 0, 0))

    async def test_cancelled_batch_keeps_slot_until_native_job_exits(self):
        started, release = asyncio.Event(), threading.Event()
        loop = asyncio.get_running_loop()
        def infer(state, path):
            loop.call_soon_threadsafe(started.set)
            if not release.wait(3):
                raise AssertionError('test did not release inference')
            return 'done'
        with patch.object(worker, '_run_batch_transcribe', infer):
            job = asyncio.create_task(worker.handle_transcribe(self.request(b'pcm')))
            try:
                await asyncio.wait_for(started.wait(), 2)
                job.cancel()
                await asyncio.sleep(0)
                self.assertEqual((self.state.active_jobs, self.state.batch_slots), (1, 1))
                self.assertTrue(self.state.inference_lock.locked())
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await job
        self.assertEqual((self.state.active_jobs, self.state.batch_slots), (0, 0))

    def frame(self, raw=b'\xff\xff', encoding='g711_ulaw', rate=8000):
        return {'message_type': 'input_audio_chunk', 'encoding': encoding, 'sample_rate': rate,
                'audio_base_64': base64.b64encode(raw).decode()}

    def test_chunk_preflight(self):
        for frame in [self.frame(), self.frame(bytes(8), 'pcm16', 16000)]:
            self.assertEqual(len(worker.decode_audio_frame(frame, self.limits, 4)), 4)
        with patch.object(base64, 'b64decode', side_effect=AssertionError('late rejection')):
            for frame, room, error in [(self.frame(), 3, 'backlog'), (self.frame(bytes(3)), 8, 'frame too large'),
                                       (self.frame(rate=16000), 8, 'Expected'), (self.frame(encoding='other'), 8, 'Expected'),
                                       (self.frame(bytes(3), 'pcm16', 16000), 8, 'whole samples')]:
                with self.assertRaisesRegex(ValueError, error):
                    worker.decode_audio_frame(frame, self.limits, room)
        with self.assertRaisesRegex(ValueError, 'Invalid base64'):
            worker.decode_audio_frame({**self.frame(), 'audio_base_64': '??=='}, self.limits, 8)

    async def test_session_capacity_backlog_and_disconnect(self):
        app = web.Application()
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', web.NotAppKeyWarning)
            app['state'] = self.state
        app.router.add_get('/realtime', worker.handle_realtime)
        async with TestClient(TestServer(app)) as client:
            ws = await client.ws_connect('/realtime')
            self.assertTrue((await ws.receive_json())['stop_ack'])
            with self.assertRaises(WSServerHandshakeError) as full:
                await client.ws_connect('/realtime')
            self.assertEqual(full.exception.status, 429)
            for _ in range(2):
                await ws.send_json(self.frame())
            await ws.send_json({'message_type': 'commit'})
            self.assertEqual((await ws.receive_json(timeout=2))['reason'], 'stop')
            for _ in range(3):
                await ws.send_json(self.frame())
            self.assertIn('backlog full', (await ws.receive_json(timeout=2))['error'])
            await ws.close()
            async with client.ws_connect('/realtime') as again:
                self.assertTrue((await again.receive_json())['stop_ack'])
        self.assertEqual(self.state.realtime_sessions, 0)


if __name__ == '__main__':
    unittest.main()
