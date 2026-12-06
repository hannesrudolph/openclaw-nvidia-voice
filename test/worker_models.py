"""Offline regression tests; real audio containers, fake inference, no weights or gateway."""
import base64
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


if __name__ == '__main__':
    unittest.main()
